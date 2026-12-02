'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const fuente = fs.readFileSync(path.join(__dirname, '../web/gmail.js'), 'utf8')
  .replace(/^import.*\n/m, "const CLIENT_ID = 'cliente-de-prueba';")
  .replace(/^export /gm, '');
const cuenta = 'persona@example.test';
const gmail = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const config = { bancos: [{ banco: 'IBK', dominios: ['netinterbank.com.pe'] }], palabras: ['consumo'], rechazos: ['codigo de seguridad'] };
const mensaje = {
  id: '1234abcdeff0',
  internalDate: String(Date.UTC(2028, 3, 7, 23, 30)),
  payload: {
    headers: [{ name: 'From', value: 'Avisos <aviso@netinterbank.com.pe>' }, { name: 'Subject', value: 'Realizaste un consumo con tu tarjeta' }],
    mimeType: 'text/plain',
    body: { data: Buffer.from('Tarjeta: ****5566\nComercio: **CAFÉ DE PRUEBA**\nMonto: **S/. 18.37**\nFecha: 07/04/2028').toString('base64url') },
  },
};

function simular(correoGmail) {
  const consultas = [];
  const contexto = vm.createContext({
    atob, URLSearchParams, TextDecoder,
    window: { google: { accounts: { oauth2: {
      hasGrantedAllScopes: () => true,
      initTokenClient: opciones => ({
        requestAccessToken() {
          assert.equal(opciones.login_hint, cuenta);
          assert.equal(opciones.scope, 'https://www.googleapis.com/auth/gmail.readonly');
          opciones.callback({ access_token: 'token-de-prueba' });
        }
      }),
    } } } },
    async fetch(url, opciones) {
      assert.ok(url.startsWith(gmail));
      assert.equal(opciones.headers.Authorization, 'Bearer token-de-prueba');
      consultas.push(url);
      const ruta = url.slice(gmail.length);
      const datos = ruta.startsWith('profile') ? { emailAddress: correoGmail } :
        ruta.startsWith('messages?') ? { messages: [{ id: mensaje.id }] } : mensaje;
      return { ok: true, json: async () => datos };
    },
  });
  vm.runInContext(fuente, contexto);
  return { contexto, consultas };
}

test('Gmail personal filtra y extrae solo los datos de la compra en el navegador', async () => {
  const { contexto, consultas } = simular(cuenta);
  const salida = await contexto.buscarEnMiGmail(cuenta, config);
  assert.match(new URL(consultas[1]).searchParams.get('q'), /from:netinterbank\.com\.pe/);
  assert.deepEqual(JSON.parse(JSON.stringify(salida)), { hayMas: false, compras: [
    { id: mensaje.id, banco: 'IBK', ultimos4: '5566', comercio: 'CAFÉ DE PRUEBA', monto: 18.37, moneda: 'PEN', fecha: '2028-04-07' }
  ] });
});

test('Gmail personal comprueba la cuenta antes de listar correos', async () => {
  const { contexto, consultas } = simular('otra@example.test');
  await assert.rejects(contexto.buscarEnMiGmail(cuenta, config), /mismo Gmail/);
  assert.equal(consultas.length, 1);
});
