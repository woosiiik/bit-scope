#!/usr/bin/env bash
# =============================================================================
# BitScope OCI VM 배포 스크립트
#
# OCI Always Free Tier VM(ARM)에 Docker Compose로 서비스를 배포한다.
# GitHub Actions에서 자동 호출되거나, 수동으로 실행할 수 있다.
#
# 사용법:
#   ./scripts/deploy.sh                # 전체 배포 (빌드 + 재시작)
#   ./scripts/deploy.sh --web-only     # 프론트엔드(web)만 배포
#   ./scripts/deploy.sh --api-only     # 백엔드(api)만 배포
#   ./scripts/deploy.sh --no-build     # 빌드 없이 재시작만
#   ./scripts/deploy.sh --rollback     # 이전 버전으로 롤백
#
# 환경 변수:
#   DEPLOY_PATH - 배포 경로 (기본: /home/ubuntu/bitscope)
#
# 요구사항: NF2.4, NF6.4
# =============================================================================

set -euo pipefail

# ---------------------------------------------------------------------------
# 설정
# ---------------------------------------------------------------------------
DEPLOY_PATH="${DEPLOY_PATH:-/home/ubuntu/bitscope}"
LOG_FILE="${DEPLOY_PATH}/deploy.log"
BACKUP_DIR="${DEPLOY_PATH}/backups"
LOCK_FILE="${DEPLOY_PATH}/deploy.lock"
HEALTH_CHECK_TIMEOUT=120  # 초
HEALTH_CHECK_INTERVAL=5   # 초
HTTP_CHECK_TIMEOUT=30     # 초
REQUIRED_SERVICES=(mysql api web nginx)

# 색상 코드 (터미널 출력용)
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

# ---------------------------------------------------------------------------
# 유틸리티 함수
# ---------------------------------------------------------------------------

log() {
  local timestamp
  timestamp=$(date '+%Y-%m-%d %H:%M:%S')
  echo -e "${GREEN}[${timestamp}]${NC} $1"
  echo "[${timestamp}] $1" >> "${LOG_FILE}" 2>/dev/null || true
}

warn() {
  local timestamp
  timestamp=$(date '+%Y-%m-%d %H:%M:%S')
  echo -e "${YELLOW}[${timestamp}] WARNING:${NC} $1"
  echo "[${timestamp}] WARNING: $1" >> "${LOG_FILE}" 2>/dev/null || true
}

error() {
  local timestamp
  timestamp=$(date '+%Y-%m-%d %H:%M:%S')
  echo -e "${RED}[${timestamp}] ERROR:${NC} $1" >&2
  echo "[${timestamp}] ERROR: $1" >> "${LOG_FILE}" 2>/dev/null || true
}

# 사전 조건 검증
check_prerequisites() {
  log "사전 조건 검증 중..."

  # Docker 설치 확인
  if ! command -v docker &> /dev/null; then
    error "Docker가 설치되어 있지 않습니다."
    exit 1
  fi

  # Docker Compose 확인
  if ! docker compose version &> /dev/null; then
    error "Docker Compose가 설치되어 있지 않습니다."
    exit 1
  fi

  # 배포 잠금(flock)과 접속 확인(curl)에 필요한 명령 확인
  local cmd
  for cmd in flock curl; do
    if ! command -v "${cmd}" &> /dev/null; then
      error "${cmd} 명령이 설치되어 있지 않습니다."
      exit 1
    fi
  done

  # 배포 디렉토리 확인
  if [ ! -d "${DEPLOY_PATH}" ]; then
    error "배포 디렉토리가 존재하지 않습니다: ${DEPLOY_PATH}"
    error "먼저 리포지토리를 클론해주세요: git clone <repo> ${DEPLOY_PATH}"
    exit 1
  fi

  # .env 파일 확인
  if [ ! -f "${DEPLOY_PATH}/.env" ]; then
    warn ".env 파일이 없습니다. .env.example에서 복사합니다."
    cp "${DEPLOY_PATH}/.env.example" "${DEPLOY_PATH}/.env"
    warn ".env 파일을 환경에 맞게 수정해야 합니다."
  fi

  log "사전 조건 검증 완료"
}

# 동시 배포 방지
#
# 빌드가 겹치면 서버 메모리가 고갈되어 MySQL까지 강제 종료될 수 있다.
# 잠금은 fd 9를 물려받은 자식 프로세스(docker compose build 등)가 모두 끝나야 풀리므로,
# 스크립트만 종료되고 빌드가 남아 있는 경우에도 새 배포를 막는다.
acquire_lock() {
  # 진행 중인 배포의 정보를 지우지 않도록 추가 모드로 연다
  exec 9>>"${LOCK_FILE}"

  if ! flock -n 9; then
    error "이미 다른 배포가 진행 중입니다: $(cat "${LOCK_FILE}")"
    error "끝난 뒤 다시 실행해주세요. 진행 상황: tail -f ${LOG_FILE}"
    exit 1
  fi

  echo "PID $$, 시작 $(date '+%Y-%m-%d %H:%M:%S'), 옵션: ${*:-없음}" > "${LOCK_FILE}"
  trap on_exit EXIT
}

# 어떤 단계에서 중단되더라도 실패 기록을 남긴다
on_exit() {
  local code=$?
  if [ "${code}" -ne 0 ]; then
    error "=== BitScope 배포 실패 (종료 코드 ${code}) ==="
  fi
}

# 현재 상태 백업
backup_current_state() {
  log "현재 상태 백업 중..."

  mkdir -p "${BACKUP_DIR}"

  local backup_name
  backup_name="backup-$(date '+%Y%m%d-%H%M%S')"
  local backup_path="${BACKUP_DIR}/${backup_name}"

  # 현재 커밋 해시 저장
  cd "${DEPLOY_PATH}"
  git rev-parse HEAD > "${backup_path}.commit" 2>/dev/null || true

  # 현재 Docker 이미지 태그 저장
  docker compose ps --format '{{.Image}}' > "${backup_path}.images" 2>/dev/null || true

  # 오래된 백업 정리 (최근 5개만 유지)
  ls -t "${BACKUP_DIR}"/backup-*.commit 2>/dev/null | tail -n +6 | while read -r old_backup; do
    local base_name="${old_backup%.commit}"
    rm -f "${base_name}.commit" "${base_name}.images"
  done

  log "백업 완료: ${backup_name}"
  echo "${backup_name}"
}

# 최신 코드 풀
pull_latest() {
  log "최신 코드 pull 중..."
  cd "${DEPLOY_PATH}"

  git fetch origin main
  git reset --hard origin/main

  log "코드 업데이트 완료: $(git rev-parse --short HEAD)"
}

# Docker 이미지 빌드
build_images() {
  local target="$1"
  cd "${DEPLOY_PATH}"

  case "${target}" in
    "web")
      log "프론트엔드(web) Docker 이미지 빌드 중..."
      docker compose build --no-cache web
      ;;
    "api")
      log "백엔드(api) Docker 이미지 빌드 중..."
      docker compose build --no-cache api
      ;;
    "all")
      log "전체 Docker 이미지 빌드 중..."
      docker compose build --no-cache web api
      ;;
    *)
      error "알 수 없는 빌드 타겟: ${target}"
      exit 1
      ;;
  esac

  log "Docker 이미지 빌드 완료"
}

# 서비스 재시작
restart_services() {
  local target="$1"
  cd "${DEPLOY_PATH}"

  case "${target}" in
    "web")
      log "프론트엔드(web) 서비스 재시작 중..."
      docker compose up -d web
      ;;
    "api")
      log "백엔드(api) 서비스 재시작 중..."
      docker compose up -d api
      ;;
    "all")
      log "전체 서비스 재시작 중..."
      docker compose up -d
      ;;
    *)
      error "알 수 없는 재시작 타겟: ${target}"
      exit 1
      ;;
  esac
}

# 정상이 아닌 서비스를 "이름=상태/헬스" 형식으로 출력한다 (모두 정상이면 출력 없음)
#
# 재시작을 반복하거나 컨테이너가 없는 서비스도 비정상으로 판정한다.
list_abnormal_services() {
  local service container_id state
  for service in "${REQUIRED_SERVICES[@]}"; do
    container_id=$(docker compose ps -aq "${service}" 2>/dev/null || true)
    if [ -z "${container_id}" ]; then
      echo "${service}=컨테이너 없음"
      continue
    fi
    state=$(docker inspect \
      --format '{{.State.Status}}/{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' \
      "${container_id}" 2>/dev/null || echo "조회 실패")
    if [ "${state}" != "running/healthy" ]; then
      echo "${service}=${state}"
    fi
  done
}

# 헬스체크 대기
wait_for_health() {
  log "헬스체크 대기 중 (최대 ${HEALTH_CHECK_TIMEOUT}초)..."
  cd "${DEPLOY_PATH}"

  local elapsed=0
  local abnormal
  while true; do
    abnormal=$(list_abnormal_services)
    if [ -z "${abnormal}" ]; then
      log "모든 서비스가 정상 상태입니다."
      return 0
    fi

    if [ "${elapsed}" -ge "${HEALTH_CHECK_TIMEOUT}" ]; then
      break
    fi
    echo -n "."
    sleep "${HEALTH_CHECK_INTERVAL}"
    elapsed=$((elapsed + HEALTH_CHECK_INTERVAL))
  done

  echo ""
  warn "헬스체크 타임아웃 (${HEALTH_CHECK_TIMEOUT}초 경과). 비정상 서비스: ${abnormal//$'\n'/, }"
  return 1
}

# 실행 중인 nginx가 리포지토리의 최신 설정을 쓰고 있는지 확인
nginx_config_is_current() {
  docker compose exec -T nginx cat /etc/nginx/nginx.conf < /dev/null 2>/dev/null \
    | cmp -s - infra/nginx/nginx.conf \
    && docker compose exec -T nginx cat /etc/nginx/conf.d/default.conf < /dev/null 2>/dev/null \
      | cmp -s - infra/nginx/default.conf
}

# nginx가 새 컨테이너 주소와 최신 설정을 사용하도록 갱신
#
# 설정 파일은 개별 파일로 마운트되어 있어 git이 파일을 교체하면 컨테이너는 계속 옛 파일을 본다.
# 따라서 설정이 바뀐 경우에는 reload가 아니라 컨테이너를 다시 만들어야 한다.
refresh_nginx() {
  log "nginx 갱신 중..."
  cd "${DEPLOY_PATH}"

  if nginx_config_is_current; then
    if docker compose exec -T nginx nginx -s reload < /dev/null; then
      log "nginx reload 완료"
      return 0
    fi
    error "nginx reload에 실패했습니다."
    return 1
  fi

  # 잘못된 설정으로 서비스가 내려가지 않도록 임시 컨테이너에서 먼저 검증한다
  log "nginx 설정이 변경되어 검증 후 컨테이너를 다시 만듭니다."
  if ! docker compose run --rm --no-deps -T nginx nginx -t < /dev/null; then
    error "새 nginx 설정이 올바르지 않아 기존 nginx를 유지합니다."
    docker compose exec -T nginx nginx -s reload < /dev/null || true
    return 1
  fi

  if ! docker compose up -d --no-deps --force-recreate nginx; then
    error "nginx 컨테이너를 다시 만들지 못했습니다."
    return 1
  fi
  log "nginx 재생성 완료"
}

# nginx를 거쳐 프론트엔드와 백엔드에 실제로 접속되는지 확인
verify_http() {
  log "접속 확인 중 (최대 ${HTTP_CHECK_TIMEOUT}초)..."
  cd "${DEPLOY_PATH}"

  local address
  address=$(docker compose port nginx 80 2>/dev/null || true)
  if [ -z "${address}" ]; then
    error "nginx의 접속 주소를 찾을 수 없습니다."
    return 1
  fi

  local path code
  local deadline=$((SECONDS + HTTP_CHECK_TIMEOUT))
  for path in "/" "/api/backend/"; do
    while true; do
      code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://${address}${path}" || true)
      if [ "${code}" = "200" ]; then
        log "접속 정상: ${path} (200)"
        break
      fi
      if [ "${SECONDS}" -ge "${deadline}" ]; then
        error "접속 실패: ${path} (응답 코드 ${code})"
        return 1
      fi
      sleep 2
    done
  done
}

# 서비스를 재시작하고 nginx 갱신과 접속 확인까지 마친다
#
# 앞 단계가 실패해도 컨테이너 주소는 이미 바뀌었을 수 있으므로 nginx 갱신은 항상 수행한다.
restart_and_verify() {
  local target="$1"
  local result=0

  restart_services "${target}" || result=1
  wait_for_health || result=1
  refresh_nginx || result=1
  verify_http || result=1

  return "${result}"
}

# 롤백 실행
rollback() {
  log "롤백 시작..."
  cd "${DEPLOY_PATH}"

  # 가장 최근 백업 찾기
  local latest_backup
  latest_backup=$(ls -t "${BACKUP_DIR}"/backup-*.commit 2>/dev/null | head -1)

  if [ -z "${latest_backup}" ]; then
    error "롤백할 백업이 없습니다."
    exit 1
  fi

  local commit_hash
  commit_hash=$(cat "${latest_backup}")
  log "롤백 대상 커밋: ${commit_hash}"

  git checkout "${commit_hash}"

  build_images "all"

  if restart_and_verify "all"; then
    log "롤백 완료"
  else
    error "롤백 후 상태 확인 실패. 수동 확인이 필요합니다."
    print_status
    exit 1
  fi
}

# 미사용 Docker 리소스 정리
cleanup() {
  log "미사용 Docker 리소스 정리 중..."
  docker image prune -f
  log "정리 완료"
}

# 배포 결과 출력
print_status() {
  cd "${DEPLOY_PATH}"
  echo ""
  log "========================================="
  log " BitScope 배포 상태"
  log "========================================="
  log " 커밋: $(git rev-parse --short HEAD)"
  log " 시간: $(date '+%Y-%m-%d %H:%M:%S %Z')"
  echo ""
  docker compose ps
  echo ""
  log "========================================="
}

# ---------------------------------------------------------------------------
# 메인 로직
# ---------------------------------------------------------------------------

main() {
  local mode="all"
  local skip_build=false
  local do_rollback=false
  local args="$*"

  # 인수 파싱
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --web-only)
        mode="web"
        shift
        ;;
      --api-only)
        mode="api"
        shift
        ;;
      --no-build)
        skip_build=true
        shift
        ;;
      --rollback)
        do_rollback=true
        shift
        ;;
      -h|--help)
        echo "사용법: $0 [옵션]"
        echo ""
        echo "옵션:"
        echo "  --web-only    프론트엔드(web)만 배포"
        echo "  --api-only    백엔드(api)만 배포"
        echo "  --no-build    빌드 없이 재시작만"
        echo "  --rollback    이전 버전으로 롤백"
        echo "  -h, --help    도움말 표시"
        exit 0
        ;;
      *)
        error "알 수 없는 인수: $1"
        exit 1
        ;;
    esac
  done

  check_prerequisites
  acquire_lock "${args}"

  log "=== BitScope 배포 시작 ==="

  if [ "${do_rollback}" = true ]; then
    rollback
    print_status
    exit 0
  fi

  # 백업
  backup_current_state

  # 코드 업데이트
  pull_latest

  # 빌드
  if [ "${skip_build}" = false ]; then
    build_images "${mode}"
  fi

  # 서비스 재시작 및 확인
  if restart_and_verify "${mode}"; then
    log "배포 성공"
  else
    print_status
    warn "서비스가 비정상 상태입니다. 로그를 확인해주세요."
    warn "롤백하려면: $0 --rollback"
    exit 1
  fi

  # 정리
  cleanup

  # 상태 출력
  print_status

  log "=== BitScope 배포 완료 ==="
}

main "$@"
