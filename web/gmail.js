import { CLIENT_ID } from './config.js';

const LECTURA = 'https://www.googleapis.com/auth/gmail.readonly';
const BASE = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const normalizar = texto => String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const textoPlano = dato => new TextDecoder().decode(Uint8Array.from(atob(dato.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0)));

function autorizar(email) {
  const oauth = window.google?.accounts?.oauth2;
  if (!oauth) throw new Error('Google todavía no está listo. Vuelve a intentar en unos segundos.');
  return new Promise((resolve, reject) => {
    const cliente = oauth.initTokenClient({
      client_id: CLIENT_ID,
      scope: LECTURA,
      include_granted_scopes: false,
      login_hint: email,
      callback: respuesta => {
        if (respuesta.access_token && oauth.hasGrantedAllScopes(respuesta, LECTURA)) resolve(respuesta.access_token);
        else reject(new Error('Google no concedió acceso de lectura a Gmail.'));
      },
      error_callback: () => reject(new Error('Abre FinFamily en tu navegador y permite la ventana de autorización de Google.'))
    });
    cliente.requestAccessToken({ prompt: '' });
  });
}

function partesTexto(parte) {
  if (!parte || parte.filename) return [];
  return [parte, ...(parte.parts || []).flatMap(partesTexto)];
}

function cuerpoDe(payload) {
  const partes = partesTexto(payload);
  const plano = partes.find(p => p.mimeType === 'text/plain' && p.body?.data);
  if (plano) return textoPlano(plano.body.data);
  const html = partes.find(p => p.mimeType === 'text/html' && p.body?.data);
  if (!html) return '';
  const contenedor = document.createElement('textarea');
  contenedor.innerHTML = textoPlano(html.body.data).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/?(?:p|div|td|tr|li|br)\b[^>]*>/gi, '\n').replace(/<[^>]*>/g, '');
  return contenedor.value.replace(/\u00a0/g, ' ');
}

export function extraerCompra(mensaje, bancos, rechazos) {
  const cabeceras = mensaje.payload?.headers || [];
  const cabecera = nombre => cabeceras.find(c => c.name.toLowerCase() === nombre)?.value || '';
  const dominio = cabecera('from').toLowerCase().match(/@([a-z0-9.-]+)\s*>?\s*$/)?.[1];
  const banco = bancos.find(b => b.dominios.some(d => dominio === d || dominio?.endsWith('.' + d)))?.banco;
  const asunto = normalizar(cabecera('subject'));
  if (!banco || !/\b(consumo|compra|operacion|transaccion|cargo)\b/.test(asunto) || rechazos.some(p => asunto.includes(p))) return null;
  const original = cuerpoDe(mensaje.payload);
  const cuerpo = original.replace(/\*/g, ' ').replace(/\r/g, '');
  if (/tarjeta(?: de)? debito/.test(normalizar(asunto + ' ' + cuerpo))) return null;
  const monto = cuerpo.match(/(US\$|USD|S\/\.?|PEN)\s*([\d.,]+)/i);
  const comercio = cuerpo.match(/(?:comercio|establecimiento|negocio|tienda)\s*:\s*([^\n;]+?)(?=\s+(?:Monto|Importe|Fecha|Tarjeta|Hora)\b|[\n;]|$)/i)
    || cuerpo.match(/\ben\s+(?!tu\b|el\b|la\b)([^\n;,]{2,80}?)(?=\s+(?:con|por|el\s+\d|a\s+las)\b|[\n;,]|$)/i);
  const ultimos4 = cuerpo.match(/(?:tarjeta\s*:\s*|terminad[ao]\s+en\s*|[xX•]{2,}\s*)(\d{4})\b/i)?.[1] ||
    original.match(/\*{2,}\s*(\d{4})\b/)?.[1];
  const fecha = cuerpo.match(/\b(\d{1,2})[/-](\d{1,2})[/-](\d{4})\b/);
  const fechaCorreo = new Date(Number(mensaje.internalDate) - 5 * 3600000);
  if (!monto || !comercio || !ultimos4 || !Number.isFinite(fechaCorreo.getTime())) return null;
  const cantidad = monto[2].replace(/^[.,]+|[.,]+$/g, '').replace(/([.,])(?=\d{3}(?:\D|$))/g, '').replace(',', '.');
  const valor = Number(cantidad);
  if (!Number.isFinite(valor) || valor <= 0) return null;
  return {
    id: mensaje.id, banco, ultimos4, comercio: comercio[1].trim().slice(0, 60), monto: valor,
    moneda: /^(US\$|USD)$/i.test(monto[1]) ? 'USD' : 'PEN',
    fecha: fecha ? [fecha[3], fecha[2].padStart(2, '0'), fecha[1].padStart(2, '0')].join('-') : fechaCorreo.toISOString().slice(0, 10)
  };
}

export async function buscarEnMiGmail(email, configuracion) {
  const token = await autorizar(email);
  const pedir = async ruta => {
    const respuesta = await fetch(BASE + ruta, { headers: { Authorization: 'Bearer ' + token }, cache: 'no-store' });
    if (!respuesta.ok) {
      if (respuesta.status === 403) throw new Error('El acceso a Gmail no está habilitado para esta cuenta o FinFamily.');
      throw new Error('No se pudo consultar Gmail. Intenta de nuevo.');
    }
    return respuesta.json();
  };
  const perfil = await pedir('profile?fields=emailAddress');
  if (String(perfil.emailAddress || '').trim().toLowerCase() !== email.trim().toLowerCase()) {
    throw new Error('Elige el mismo Gmail que usas para entrar a FinFamily.');
  }
  const { bancos, palabras, rechazos } = configuracion;
  const dominios = bancos.flatMap(b => b.dominios).map(d => 'from:' + d);
  const asuntos = [...new Set(palabras.flatMap(p => [p, normalizar(p)]))].map(p => 'subject:' + p);
  const q = `newer_than:7d {${dominios.join(' ')}} {${asuntos.join(' ')}}`;
  const lista = await pedir('messages?' + new URLSearchParams({ q, maxResults: '35', fields: 'messages(id),nextPageToken' }));
  const ids = (lista.messages || []).map(m => m.id).filter(id => /^[0-9a-f]+$/i.test(id));
  const compras = [];
  for (let i = 0; i < ids.length; i += 5) {
    const mensajes = await Promise.all(ids.slice(i, i + 5).map(id => pedir('messages/' + id + '?format=full&fields=id,internalDate,payload')));
    compras.push(...mensajes.map(m => extraerCompra(m, bancos, rechazos)).filter(Boolean));
  }
  return { compras, hayMas: !!lista.nextPageToken };
}
