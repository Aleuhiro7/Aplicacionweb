// Cloudflare Worker de app.davidorihuelacoach.com: la app de los clientes, con los archivos que publica
// GitHub Pages en aleuhiro7.github.io/Aplicacionweb. La portada (/) abre la zona de entrenamiento.
export default { async fetch(request) { const url = new URL(request.url); let p = url.pathname; if (p === '/' || p === '/index.html') p = '/cliente.html'; const res = await fetch('https://aleuhiro7.github.io/Aplicacionweb' + p + url.search, { redirect: 'follow' }); return new Response(res.body, res); } };
