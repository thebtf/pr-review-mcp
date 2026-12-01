import { checkStatusResponse } from './check-status.mjs';
import { openQueueResponse } from './open-pr-queue.mjs';

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  const response = url.origin === 'https://api.github.com' &&
    (checkStatusResponse(url, method) ?? openQueueResponse(url, method, init?.body));
  if (!response) {
    console.error(`Unexpected GitHub request: ${method} ${url}`);
    process.exit(1);
  }
  Object.defineProperty(response, 'url', { value: url.href });
  return response;
};
