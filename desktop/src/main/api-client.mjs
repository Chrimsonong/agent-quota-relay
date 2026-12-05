const RETRYABLE = new Set(['SESSION_LOST', 'TIMEOUT', 'OFFLINE', 'CONFLICT']);

const STATUS = new Map([
  [401, ['SESSION_LOST', '本机控制台会话已失效，正在重连。']],
  [403, ['ORIGIN_REJECTED', '请求来源校验失败。']],
  [404, ['NOT_FOUND', '未找到对应的记录。']],
  [409, ['CONFLICT', '配置已在别处更新，请重新加载。']],
]);

export class BridgeError extends Error {
  constructor(code, message, retryable = RETRYABLE.has(code)) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.retryable = retryable;
  }
}

function fromStatus(status, payload) {
  if (status === 409 && payload?.error === 'probe-busy') {
    return new BridgeError('PROBE_BUSY', payload.message || '当前主控已有委派或试跑在运行。');
  }
  const [code, fallback] = STATUS.get(status) || ['OPERATION_FAILED', '操作失败，请稍后重试。'];
  const message = typeof payload?.error === 'string' ? payload.error : typeof payload?.message === 'string' ? payload.message : fallback;
  return new BridgeError(code, message);
}

export function createApiClient({ getSession, timeoutMs = 8000, fetchImpl = fetch }) {
  return async function request(method, pathname, body, options = {}) {
    const { origin, token } = await getSession();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? timeoutMs);
    const write = !['GET', 'HEAD'].includes(method);
    try {
      const response = await fetchImpl(`${origin}${pathname}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(write ? { Origin: origin, 'Content-Type': 'application/json' } : {}),
        },
        body: write && body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw fromStatus(response.status, payload);
      return payload;
    } catch (error) {
      if (error instanceof BridgeError) throw error;
      if (error?.name === 'AbortError') throw new BridgeError('TIMEOUT', '本机服务响应超时。', true);
      throw new BridgeError('OFFLINE', '无法连接本机控制台服务。', true);
    } finally {
      clearTimeout(timer);
    }
  };
}

export function toWireError(error) {
  if (error instanceof BridgeError) {
    return { code: error.code, message: error.message, retryable: error.retryable };
  }
  return { code: 'OPERATION_FAILED', message: '操作失败，请稍后重试。', retryable: false };
}
