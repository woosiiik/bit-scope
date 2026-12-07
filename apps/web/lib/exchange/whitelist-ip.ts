/**
 * 거래소 API Key IP Whitelist에 등록해야 하는 서버 출구(egress) IP.
 *
 * 브라우저에서 서명한 요청은 Next.js Route Handler(web 컨테이너)를 거쳐 거래소로 나가므로,
 * 거래소에는 배포 서버의 외부 출구 IP가 보인다.
 * 배포 서버를 옮기면 반드시 이 값을 갱신할 것.
 * (확인: 서버에서 `docker compose exec web node -e "fetch('https://api.ipify.org').then(r=>r.text()).then(console.log)"`)
 */
export const EXCHANGE_WHITELIST_IP = '146.56.36.94';
