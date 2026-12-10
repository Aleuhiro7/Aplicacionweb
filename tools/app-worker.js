// Cloudflare Worker de app.davidorihuelacoach.com: la app de los clientes, con los mismos archivos que
// publica GitHub Pages en davidorihuelacoach.com. La portada (/) abre la zona de entrenamiento.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    url.hostname = 'davidorihuelacoach.com';
    url.port = '';
    if (url.pathname === '/' || url.pathname === '/index.html') url.pathname = '/cliente.html';
    const res = await fetch(new Request(url, request), { redirect: 'manual' });
    const out = new Response(res.body, res);
    const loc = out.headers.get('Location');
    if (loc) out.headers.set('Location', loc.replace('https://davidorihuelacoach.com', 'https://app.davidorihuelacoach.com'));
    return out;
  },
};
