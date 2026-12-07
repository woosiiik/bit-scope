/**
 * 청산 데이터 수집 서비스
 *
 * - Binance: WebSocket wss://fstream.binance.com/market/ws/!forceOrder@arr (전 심볼, 실시간)
 * - Bybit:   WebSocket wss://stream.bybit.com/v5/public/linear allLiquidation.{symbol} (USDT 무기한 전체)
 * - OKX:     WebSocket wss://ws.okx.com:443/ws/v5/public liquidation-orders (SWAP 전체)
 * - Gate.io: REST /api/v4/futures/usdt/liq_orders (1분 폴링, 시간 커서로 중복 제거)
 *
 * 메시지 해석(side, 계약 단위 환산)은 liquidation-parsers.ts 참조.
 */

import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import WebSocket from 'ws';

import { LiquidationEntity } from './entities/liquidation.entity';
import type { GateLiqOrder, LiquidationEvent } from './liquidation-parsers';
import {
  gateLiqOrderKey,
  parseBinanceForceOrder,
  parseBybitAllLiquidation,
  parseGateLiqOrder,
  parseOkxLiquidationOrders,
} from './liquidation-parsers';

/** WebSocket 재연결 대기 (10초) */
const WS_RECONNECT_DELAY = 10_000;
/** 이 시간 동안 메시지가 하나도 없으면 죽은 연결로 보고 재연결 (연결만 되고 데이터가 안 오는 경우 대비) */
const WS_STALE_TIMEOUT = 15 * 60 * 1000;
/** Gate 폴링 간격 (1분) */
const GATE_POLL_INTERVAL_MS = 60 * 1000;
/** Gate liq_orders 1회 최대 조회 건수 (API 상한) */
const GATE_POLL_LIMIT = 1000;
/** 계약 단위 메타데이터(OKX ctVal, Gate quanto_multiplier) 갱신 간격 (1시간) */
const CONTRACT_META_REFRESH_MS = 60 * 60 * 1000;
/** Bybit 구독 요청 1건당 토픽 수 */
const BYBIT_SUBSCRIBE_CHUNK = 10;

interface ManagedWsOptions {
  name: string;
  url: string;
  onOpen?: (ws: WebSocket) => void | Promise<void>;
  onMessage: (raw: string) => void;
  /** 애플리케이션 레벨 heartbeat (거래소가 요구하는 경우) */
  heartbeat?: { intervalMs: number; payload: string };
}

@Injectable()
export class LiquidationCollectorService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(LiquidationCollectorService.name);

  private readonly sockets = new Map<string, WebSocket>();
  private isShuttingDown = false;

  /** 배치 인서트용 버퍼 */
  private buffer: LiquidationEntity[] = [];
  private flushTimer: NodeJS.Timeout | null = null;

  /** OKX instId → ctVal (USDT 선형 무기한) */
  private okxCtVal = new Map<string, number>();
  /** Gate contract → quanto_multiplier */
  private gateMultiplier = new Map<string, number>();

  /** Gate 폴링 커서: 마지막으로 처리한 시각(초)과, 그 초에 이미 처리한 항목 키별 건수 */
  private gateCursorSec = 0;
  private gateBoundaryKeys = new Map<string, number>();

  constructor(
    @InjectRepository(LiquidationEntity)
    private readonly liquidationRepo: Repository<LiquidationEntity>,
  ) {}

  async onModuleInit(): Promise<void> {
    this.logger.log('Liquidation collector 시작');
    this.flushTimer = setInterval(() => void this.flushBuffer(), 5000);

    await this.refreshContractMeta();
    await this.initGateCursor();

    this.connectBinance();
    this.connectBybit();
    this.connectOkx();
    await this.pollGateLiquidations();
  }

  onModuleDestroy(): void {
    this.isShuttingDown = true;
    for (const ws of this.sockets.values()) ws.close();
    if (this.flushTimer) clearInterval(this.flushTimer);
    void this.flushBuffer();
  }

  // ===== 공통 WebSocket 관리 =====

  private openManagedWs(opts: ManagedWsOptions): void {
    if (this.isShuttingDown) return;
    this.logger.log(`${opts.name} Liquidation WS 연결: ${opts.url}`);

    const ws = new WebSocket(opts.url);
    let heartbeatTimer: NodeJS.Timeout | null = null;
    let staleTimer: NodeJS.Timeout | null = null;

    const resetStaleTimer = () => {
      if (staleTimer) clearTimeout(staleTimer);
      staleTimer = setTimeout(() => {
        this.logger.warn(`${opts.name} Liquidation WS ${WS_STALE_TIMEOUT / 60000}분간 메시지 없음 → 재연결`);
        ws.terminate();
      }, WS_STALE_TIMEOUT);
    };

    ws.on('open', () => {
      this.logger.log(`${opts.name} Liquidation WS 연결됨`);
      resetStaleTimer();
      if (opts.heartbeat) {
        const { intervalMs, payload } = opts.heartbeat;
        heartbeatTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) ws.send(payload);
        }, intervalMs);
      }
      Promise.resolve(opts.onOpen?.(ws)).catch((err) =>
        this.logger.error(`${opts.name} Liquidation WS 초기화 실패: ${errorMessage(err)}`),
      );
    });

    ws.on('message', (data: WebSocket.RawData) => {
      resetStaleTimer();
      try {
        opts.onMessage(data.toString());
      } catch (err) {
        this.logger.warn(`${opts.name} Liquidation 메시지 처리 실패: ${errorMessage(err)}`);
      }
    });

    ws.on('close', (code) => {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (staleTimer) clearTimeout(staleTimer);
      if (this.isShuttingDown) return;
      this.logger.warn(`${opts.name} Liquidation WS 연결 끊김 (code=${code})`);
      setTimeout(() => this.openManagedWs(opts), WS_RECONNECT_DELAY);
    });

    ws.on('error', (err) => {
      this.logger.error(`${opts.name} Liquidation WS 에러: ${err.message}`);
    });

    this.sockets.set(opts.name, ws);
  }

  // ===== Binance =====

  private connectBinance(): void {
    this.openManagedWs({
      name: 'Binance',
      // 2026년 주소 체계 변경: 기존 /ws/ 경로는 연결만 되고 데이터가 오지 않는다
      url: 'wss://fstream.binance.com/market/ws/!forceOrder@arr',
      onMessage: (raw) => {
        const ev = parseBinanceForceOrder(JSON.parse(raw));
        if (ev) this.addToBuffer(ev);
      },
    });
  }

  // ===== Bybit =====

  private connectBybit(): void {
    this.openManagedWs({
      name: 'Bybit',
      url: 'wss://stream.bybit.com/v5/public/linear',
      // Bybit 권장: 20초마다 ping
      heartbeat: { intervalMs: 20_000, payload: JSON.stringify({ op: 'ping' }) },
      onOpen: async (ws) => {
        // allLiquidation은 심볼별 토픽만 지원 (심볼 없는 'allLiquidation'은 handler not found)
        // 잘못된 심볼이 하나라도 섞이면 요청 전체가 거부되므로 거래 중인 심볼 목록을 매번 새로 받는다
        const symbols = await this.fetchBybitUsdtPerpSymbols();
        for (let i = 0; i < symbols.length; i += BYBIT_SUBSCRIBE_CHUNK) {
          const args = symbols.slice(i, i + BYBIT_SUBSCRIBE_CHUNK).map((s) => `allLiquidation.${s}`);
          ws.send(JSON.stringify({ op: 'subscribe', req_id: String(i), args }));
        }
        this.logger.log(`Bybit allLiquidation 구독 요청: ${symbols.length}개 심볼`);
      },
      onMessage: (raw) => {
        const msg = JSON.parse(raw);
        if (msg.op === 'subscribe' && msg.success === false) {
          this.logger.warn(`Bybit 구독 실패 (req_id=${msg.req_id}): ${msg.ret_msg}`);
          return;
        }
        for (const ev of parseBybitAllLiquidation(msg)) this.addToBuffer(ev);
      },
    });
  }

  private async fetchBybitUsdtPerpSymbols(): Promise<string[]> {
    const res = await fetch('https://api.bybit.com/v5/market/instruments-info?category=linear&limit=1000', {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Bybit instruments-info HTTP ${res.status}`);
    const body = (await res.json()) as {
      retCode?: number;
      retMsg?: string;
      result?: { list?: Array<{ symbol: string; status: string; quoteCoin: string; contractType: string }> };
    };
    if (body.retCode !== 0 || !body.result?.list) {
      throw new Error(`Bybit instruments-info 오류: ${body.retCode} ${body.retMsg}`);
    }
    return body.result.list
      .filter((i) => i.status === 'Trading' && i.quoteCoin === 'USDT' && i.contractType === 'LinearPerpetual')
      .map((i) => i.symbol);
  }

  // ===== OKX =====

  private connectOkx(): void {
    this.openManagedWs({
      name: 'OKX',
      // 8443 포트는 퇴역 예정 공지 → 443 사용
      url: 'wss://ws.okx.com:443/ws/v5/public',
      // OKX: 30초간 데이터가 없으면 서버가 끊으므로 25초마다 'ping'
      heartbeat: { intervalMs: 25_000, payload: 'ping' },
      onOpen: (ws) => {
        ws.send(JSON.stringify({ op: 'subscribe', args: [{ channel: 'liquidation-orders', instType: 'SWAP' }] }));
      },
      onMessage: (raw) => {
        if (raw === 'pong') return;
        const msg = JSON.parse(raw);
        if (msg.event === 'error') {
          this.logger.warn(`OKX 구독 오류: ${msg.code} ${msg.msg}`);
          return;
        }
        for (const ev of parseOkxLiquidationOrders(msg, this.okxCtVal)) this.addToBuffer(ev);
      },
    });
  }

  // ===== Gate.io =====

  /** 재시작 시 이미 저장된 구간을 다시 넣지 않도록 DB의 마지막 Gate 시각부터 이어서 수집 */
  private async initGateCursor(): Promise<void> {
    const row = await this.liquidationRepo
      .createQueryBuilder('liq')
      .select('MAX(liq.timestamp)', 'maxTs')
      .where('liq.exchange = :exchange', { exchange: 'gate' })
      .getRawOne<{ maxTs: string | null }>();
    const maxTsMs = Number(row?.maxTs ?? 0);
    const nowSec = Math.floor(Date.now() / 1000);
    // DB에 데이터가 없거나 오래됐으면 최근 5분부터 시작. 경계 초의 항목은 이미 저장된 것으로 보고 건너뛴다
    this.gateCursorSec = maxTsMs > 0 ? Math.max(Math.floor(maxTsMs / 1000) + 1, nowSec - 300) : nowSec - 300;
    this.gateBoundaryKeys.clear();
  }

  @Interval('liquidation-poll-gate', GATE_POLL_INTERVAL_MS)
  async pollGateLiquidations(): Promise<void> {
    if (this.gateCursorSec === 0) return; // 초기화 전
    // 시작 시 메타데이터 조회가 실패했으면 1시간 주기를 기다리지 않고 매 폴링마다 재시도
    if (this.gateMultiplier.size === 0 || this.okxCtVal.size === 0) await this.refreshContractMeta();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const url =
        `https://api.gateio.ws/api/v4/futures/usdt/liq_orders` +
        `?from=${this.gateCursorSec}&to=${nowSec}&limit=${GATE_POLL_LIMIT}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) {
        this.logger.warn(`Gate liquidation poll HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
        return;
      }
      const items = (await res.json()) as GateLiqOrder[];
      if (!Array.isArray(items)) return;
      if (items.length >= GATE_POLL_LIMIT) {
        this.logger.warn(`Gate liquidation 1분 내 ${items.length}건 이상: 일부 누락 가능`);
      }

      // 커서 이후 항목만 수집. 커서와 같은 초는 이전 폴링에서 처리한 건수를 빼고 수집
      const seenAtBoundary = new Map<string, number>();
      let maxSec = this.gateCursorSec;
      for (const item of items) {
        const t = Number(item.time);
        if (!(t >= this.gateCursorSec)) continue;
        if (t === this.gateCursorSec) {
          const key = gateLiqOrderKey(item);
          const count = (seenAtBoundary.get(key) ?? 0) + 1;
          seenAtBoundary.set(key, count);
          if (count <= (this.gateBoundaryKeys.get(key) ?? 0)) continue;
        }
        if (t > maxSec) maxSec = t;
        const ev = parseGateLiqOrder(item, this.gateMultiplier);
        if (ev) this.addToBuffer(ev);
      }

      // 다음 커서: 이번에 본 가장 최근 초와, 그 초에 처리한 항목 키별 건수
      const nextBoundary = new Map<string, number>();
      for (const item of items) {
        if (Number(item.time) !== maxSec) continue;
        const key = gateLiqOrderKey(item);
        nextBoundary.set(key, (nextBoundary.get(key) ?? 0) + 1);
      }
      this.gateCursorSec = maxSec;
      this.gateBoundaryKeys = nextBoundary;
    } catch (err) {
      this.logger.error(`Gate liquidation poll 에러: ${errorMessage(err)}`);
    }
  }

  // ===== 계약 단위 메타데이터 =====

  @Interval('liquidation-contract-meta', CONTRACT_META_REFRESH_MS)
  async refreshContractMeta(): Promise<void> {
    await Promise.all([this.refreshOkxCtVal(), this.refreshGateMultiplier()]);
  }

  private async refreshOkxCtVal(): Promise<void> {
    try {
      const res = await fetch('https://www.okx.com/api/v5/public/instruments?instType=SWAP', {
        signal: AbortSignal.timeout(10_000),
      });
      const body = (await res.json()) as {
        code?: string;
        msg?: string;
        data?: Array<{ instId: string; ctVal: string; ctValCcy: string; ctType: string }>;
      };
      if (body.code !== '0' || !Array.isArray(body.data)) {
        throw new Error(`OKX instruments 오류: ${body.code} ${body.msg}`);
      }
      const next = new Map<string, number>();
      for (const i of body.data) {
        const ctVal = parseFloat(i.ctVal);
        if (i.ctType === 'linear' && i.instId.endsWith('-USDT-SWAP') && ctVal > 0) next.set(i.instId, ctVal);
      }
      this.okxCtVal = next;
    } catch (err) {
      this.logger.error(`OKX ctVal 갱신 실패 (기존 값 유지 ${this.okxCtVal.size}개): ${errorMessage(err)}`);
    }
  }

  private async refreshGateMultiplier(): Promise<void> {
    try {
      const res = await fetch('https://api.gateio.ws/api/v4/futures/usdt/contracts', {
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as Array<{ name: string; quanto_multiplier: string }>;
      const next = new Map<string, number>();
      for (const c of body) {
        const m = parseFloat(c.quanto_multiplier);
        if (m > 0) next.set(c.name, m);
      }
      this.gateMultiplier = next;
    } catch (err) {
      this.logger.error(`Gate multiplier 갱신 실패 (기존 값 유지 ${this.gateMultiplier.size}개): ${errorMessage(err)}`);
    }
  }

  // ===== 저장 =====

  private addToBuffer(ev: LiquidationEvent): void {
    this.buffer.push(this.liquidationRepo.create(ev));
  }

  /** 버퍼를 DB에 일괄 저장 */
  private async flushBuffer(): Promise<void> {
    if (this.buffer.length === 0) return;

    const toInsert = this.buffer;
    this.buffer = [];

    try {
      await this.liquidationRepo.insert(toInsert);
      if (toInsert.length > 10) {
        this.logger.debug(`Liquidation ${toInsert.length}건 저장`);
      }
    } catch (err) {
      this.logger.error(`Liquidation 저장 실패: ${errorMessage(err)}`);
    }
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
