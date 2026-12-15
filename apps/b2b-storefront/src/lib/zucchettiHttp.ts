import http from 'node:http';
import https from 'node:https';

/**
 * Esegue richieste HTTP/HTTPS verso Zucchetti tramite `node:http`/`node:https` nativi
 * con `rejectUnauthorized: false`, evitando l'incompatibilità `undici` dispatcher
 * (`UND_ERR_INVALID_ARG: invalid onError method`) nei bundle Next.js su Node 24+.
 */
export async function zucchettiFetch(
  rawUrl: string,
  options: RequestInit = {},
  timeoutMs = 15000
): Promise<Response> {
  const parsed = new URL(rawUrl);
  const isHttps = parsed.protocol === 'https:';
  const mod = isHttps ? https : http;

  const headersObj: Record<string, string> = {};
  if (options.headers) {
    if (options.headers instanceof Headers) {
      options.headers.forEach((v, k) => {
        headersObj[k] = v;
      });
    } else if (Array.isArray(options.headers)) {
      for (const [k, v] of options.headers) {
        headersObj[k] = v;
      }
    } else {
      for (const [k, v] of Object.entries(options.headers)) {
        if (v !== undefined) headersObj[k] = String(v);
      }
    }
  }

  let bodyBuf: Buffer | undefined;
  if (options.body !== undefined && options.body !== null) {
    const buf = typeof options.body === 'string'
      ? Buffer.from(options.body, 'utf8')
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(String(options.body), 'utf8');
    bodyBuf = buf;
    if (!headersObj['Content-Length'] && !headersObj['content-length']) {
      headersObj['Content-Length'] = String(buf.byteLength);
    }
  }

  return new Promise<Response>((resolve, reject) => {
    const req = mod.request(
      parsed,
      {
        method: options.method || 'GET',
        headers: headersObj,
        timeout: timeoutMs,
        ...(isHttps ? { rejectUnauthorized: false } : {}),
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const resHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) resHeaders.append(k, item);
            } else if (v !== undefined) {
              resHeaders.set(k, v);
            }
          }
          resolve(
            new Response(buf, {
              status: res.statusCode || 500,
              statusText: res.statusMessage || '',
              headers: resHeaders,
            })
          );
        });
      }
    );

    const onAbort = () => {
      req.destroy(new Error('Request aborted'));
    };

    if (options.signal) {
      if (options.signal.aborted) {
        req.destroy(new Error('Request aborted'));
        reject(new Error('Request aborted'));
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    req.on('timeout', () => {
      req.destroy(new Error(`Timeout Zucchetti dopo ${timeoutMs}ms`));
    });

    req.on('error', (err) => {
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    req.on('close', () => {
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
    });

    if (bodyBuf) {
      req.write(bodyBuf);
    }
    req.end();
  });
}
