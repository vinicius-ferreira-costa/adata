/**
 * tema.js — roda no <head>, antes da primeira pintura.
 *
 * O tema fica em localStorage e não em chrome.storage porque este último é
 * assíncrono: o popup abriria claro e piscaria para escuro. Um <script> inline
 * resolveria também, mas o CSP das extensões o bloqueia.
 */

"use strict";

(() => {
  const raiz = document.documentElement;
  raiz.dataset.tema = localStorage.getItem("tema") === "escuro" ? "escuro" : "claro";
  // O mesmo HTML serve de popup e de painel lateral (ver background.js).
  raiz.dataset.modo = location.search === "?painel" ? "painel" : "popup";
})();
