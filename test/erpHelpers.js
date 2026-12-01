import { createErpMockApp } from '../erp-mock/server.js';

/** Levanta el ERP mock en un puerto libre de 127.0.0.1. */
export async function startErpMock(opts) {
  const mock = createErpMockApp({ getDelayMs: () => 0, ...opts });
  const server = await new Promise((resolve) => {
    const s = mock.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  return {
    ...mock,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
