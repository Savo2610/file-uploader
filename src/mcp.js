// Model Context Protocol über „Streamable HTTP“, so knapp wie möglich.
//
// Bewusst zustandslos: keine Sitzungs-ID, kein SSE-Strom, jede POST-Anfrage
// steht für sich. Das reicht, weil der Server nur Werkzeuge anbietet und nie
// von sich aus etwas an den Client schickt. Dafür braucht es weder Durable
// Objects noch eine Bibliothek – nur JSON-RPC rein, JSON-RPC raus.
//
// Was die Werkzeuge tun, steht nicht hier, sondern in src/index.js neben den
// übrigen Routen. Diese Datei kennt nur das Protokoll.

// Neueste zuerst. Fragt ein Client nach einer davon, bekommt er sie; sonst die
// neueste, und er entscheidet selbst, ob er damit leben kann.
const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

// Fehlermeldung eines Werkzeugs, die der Agent zu sehen bekommen soll. Alles
// andere, was schiefgeht, wird zu einem nichtssagenden „Serverfehler.“.
export class ToolError extends Error {}

const HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store',
};

const antwort = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: HEADERS });

const ergebnis = (id, result) => ({ jsonrpc: '2.0', id, result });
const fehler = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

// Maximale Anzahl JSON-RPC-Aufrufe in einer einzelnen Stapel-Anfrage.
const MAX_BATCH = 20;

async function leseRumpfBegrenzt(request, maxBytes) {
  if (!maxBytes) return request.text();
  if (!request.body) return '';

  const reader = request.body.getReader();
  const teile = [];
  let gesamt = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    gesamt += value.byteLength;
    if (gesamt > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    teile.push(value);
  }

  const puffer = new Uint8Array(gesamt);
  let pos = 0;
  for (const t of teile) {
    puffer.set(t, pos);
    pos += t.byteLength;
  }
  return new TextDecoder().decode(puffer);
}

// server: { info, instructions, maxBodyBytes,
//           tools: [{ name, title, description, inputSchema, annotations, run }] }
export async function handleMcp(request, server) {
  if (request.method !== 'POST') {
    // GET wäre der Rückkanal für Nachrichten vom Server. Den gibt es hier
    // nicht, und 405 ist die im Protokoll vorgesehene Antwort darauf.
    return new Response(null, { status: 405, headers: { Allow: 'POST', ...HEADERS } });
  }

  // Schutz gegen DNS-Rebinding und fremde Seiten: Agenten schicken gar keinen
  // Origin, ein Browser auf einer anderen Seite schon.
  const origin = request.headers.get('Origin');
  if (origin && origin !== new URL(request.url).origin) {
    return antwort(fehler(null, -32600, 'Origin nicht erlaubt.'), 403);
  }

  const laenge = Number(request.headers.get('Content-Length'));
  if (server.maxBodyBytes && laenge > server.maxBodyBytes) {
    return antwort(fehler(null, -32600, 'Anfrage zu groß.'), 413);
  }

  const roh = await leseRumpfBegrenzt(request, server.maxBodyBytes);
  if (roh === null) {
    return antwort(fehler(null, -32600, 'Anfrage zu groß.'), 413);
  }

  let nachricht;
  try { nachricht = JSON.parse(roh); }
  catch { return antwort(fehler(null, -32700, 'Parse error'), 400); }

  const stapel = Array.isArray(nachricht);
  if (stapel && nachricht.length > MAX_BATCH) {
    return antwort(fehler(null, -32600, `Stapel zu groß (max. ${MAX_BATCH}).`), 400);
  }
  const antworten = [];
  for (const m of stapel ? nachricht : [nachricht]) {
    const a = await bearbeiten(m, server);
    if (a) antworten.push(a);
  }

  // Nur Benachrichtigungen (etwa „initialized“): angenommen, nichts zu sagen.
  if (!antworten.length) return new Response(null, { status: 202 });
  return antwort(stapel ? antworten : antworten[0]);
}

async function bearbeiten(m, server) {
  if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') {
    return fehler(m?.id ?? null, -32600, 'Invalid Request');
  }
  // Antwort des Clients auf eine Frage des Servers – stellt dieser Server nie.
  if (typeof m.method !== 'string') return null;
  // Benachrichtigung: kein id, keine Antwort.
  if (!('id' in m)) return null;

  const { id, method, params } = m;

  switch (method) {
    case 'initialize': {
      const gewuenscht = params?.protocolVersion;
      return ergebnis(id, {
        protocolVersion: VERSIONS.includes(gewuenscht) ? gewuenscht : VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: server.info,
        instructions: server.instructions,
      });
    }

    case 'ping':
      return ergebnis(id, {});

    case 'tools/list':
      return ergebnis(id, {
        tools: server.tools.map(({ name, title, description, inputSchema, annotations }) =>
          ({ name, title, description, inputSchema, annotations })),
      });

    case 'tools/call': {
      const tool = server.tools.find(t => t.name === params?.name);
      if (!tool) return fehler(id, -32602, `Unbekanntes Werkzeug: ${params?.name}`);

      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        const text = await tool.run(args);
        return ergebnis(id, { content: [{ type: 'text', text }], isError: false });
      } catch (err) {
        if (!(err instanceof ToolError)) console.error('mcp', tool.name, err?.stack || err);
        const text = err instanceof ToolError ? err.message : 'Serverfehler.';
        return ergebnis(id, { content: [{ type: 'text', text }], isError: true });
      }
    }

    default:
      return fehler(id, -32601, `Unbekannte Methode: ${method}`);
  }
}
