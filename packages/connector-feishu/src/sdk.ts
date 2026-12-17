import { defaultHttpInstance, type HttpInstance, type HttpRequestOptions, type Logger as SdkLogger } from '@larksuiteoapi/node-sdk';
import type { Logger } from '@boss/protocol';

const options = <D>(input?: HttpRequestOptions<D>): HttpRequestOptions<D> => ({ ...input, timeout: input?.timeout ?? 15_000 });
// This exported SDK instance unwraps response.data in its response interceptor.
// Axios's own type cannot describe that interceptor; the SDK's public port can.
const transport = defaultHttpInstance as unknown as HttpInstance;

/** Keep the SDK's response handling, without changing its shared HTTP defaults. */
export const sdkHttp: HttpInstance = {
  request: <T, R = T, D = unknown>(input: HttpRequestOptions<D>) => transport.request<T, R, D>(options(input)),
  get: <T, R = T, D = unknown>(url: string, input?: HttpRequestOptions<D>) => transport.get<T, R, D>(url, options(input)),
  delete: <T, R = T, D = unknown>(url: string, input?: HttpRequestOptions<D>) => transport.delete<T, R, D>(url, options(input)),
  head: <T, R = T, D = unknown>(url: string, input?: HttpRequestOptions<D>) => transport.head<T, R, D>(url, options(input)),
  options: <T, R = T, D = unknown>(url: string, input?: HttpRequestOptions<D>) => transport.options<T, R, D>(url, options(input)),
  post: <T, R = T, D = unknown>(url: string, data?: D, input?: HttpRequestOptions<D>) => transport.post<T, R, D>(url, data, options(input)),
  put: <T, R = T, D = unknown>(url: string, data?: D, input?: HttpRequestOptions<D>) => transport.put<T, R, D>(url, data, options(input)),
  patch: <T, R = T, D = unknown>(url: string, data?: D, input?: HttpRequestOptions<D>) => transport.patch<T, R, D>(url, data, options(input)),
};

/**
 * SDK errors can contain an entire HTTP request, including its credential. Keep
 * those objects out of logs; the API caller reports the safe business error.
 */
export function safeSdkLogger(logger: Logger): SdkLogger {
  return {
    error: () => logger.warn('Feishu SDK request or connection failed'),
    warn: () => logger.warn('Feishu SDK reported a warning'),
    info() {},
    debug() {},
    trace() {},
  };
}
