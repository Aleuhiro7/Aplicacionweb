// Cloudflare Worker de gestion.davidorihuelacoach.com: sirve la app del entrenador desde su propio
// subdominio, con los mismos archivos que publica GitHub Pages en davidorihuelacoach.com.
// Se pega tal cual en Cloudflare → Workers → (el worker) → Editar código.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    url.hostname = 'davidorihuelacoach.com';
    url.port = '';
    const res = await fetch(new Request(url, request), { redirect: 'manual' });
    const out = new Response(res.body, res);
    out.headers.set('X-Robots-Tag', 'noindex, nofollow'); // que Google no lo muestre
    const loc = out.headers.get('Location');
    if (loc) out.headers.set('Location', loc.replace('https://davidorihuelacoach.com', 'https://gestion.davidorihuelacoach.com'));
    return out;
  },
};
