// Cloudflare Worker de gestion.davidorihuelacoach.com: sirve la app del entrenador desde su propio
// subdominio, con los archivos que publica GitHub Pages en aleuhiro7.github.io/Aplicacionweb.
// (davidorihuelacoach.com es la página web, en el repositorio davidorihuelaweb.)
export default { async fetch(request) { const url = new URL(request.url); const res = await fetch('https://aleuhiro7.github.io/Aplicacionweb' + url.pathname + url.search, { redirect: 'follow' }); const out = new Response(res.body, res); out.headers.set('X-Robots-Tag', 'noindex, nofollow'); return out; } };
