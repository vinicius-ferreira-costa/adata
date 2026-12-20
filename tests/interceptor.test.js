/** Escolha do token na captura ativa: roda o interceptor.js real num mundo falso. */

"use strict";

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const CODIGO = fs.readFileSync(path.join(__dirname, "..", "src", "interceptor.js"), "utf8");
const jwt = (nome, exp) =>
  `${nome}.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.assinatura`;
const daquiA = (segundos) => Math.floor(Date.now() / 1000) + segundos;

function tokenUsado(armazenado) {
  const chamadas = [];
  const localStorage = { ...armazenado };
  Object.defineProperty(localStorage, "getItem", { value: (k) => armazenado[k] });
  const window = {
    fetch: (url, opcoes) => {
      chamadas.push(opcoes.headers.Authorization);
      return new Promise(() => {});
    },
    location: { origin: "x" },
  };
  function XMLHttpRequest() {}
  vm.runInNewContext(CODIGO, {
    window, localStorage, XMLHttpRequest, atob, URL,
    document: { readyState: "complete" },
    setTimeout: (fn) => fn(),
    console: { debug() {}, warn() {} },
  });
  return chamadas[0];
}

test("ignora token vencido mesmo quando aparece primeiro", () => {
  const valido = jwt("novo", daquiA(3600));
  expect(tokenUsado({ "a.accessToken": jwt("velho", daquiA(-60)), "b.accessToken": valido }))
    .toBe(`Bearer ${valido}`);
});

test("sem token válido, não chama a API", () => {
  expect(tokenUsado({ "a.accessToken": jwt("velho", daquiA(-60)), outro: "x" })).toBeUndefined();
});
