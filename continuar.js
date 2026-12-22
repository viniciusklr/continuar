const { chromium } = require("playwright-core");
const fs = require("fs");
const path = require("path");
const fetch = globalThis.fetch;

const ALLSTACKIN_BASE_URL = "https://allstackin-login.outlier872.workers.dev";
const TOKEN_API_URL = ALLSTACKIN_BASE_URL + "/api/native/heartbeat";
const TOKEN_START_URL = ALLSTACKIN_BASE_URL + "/api/native/start";
const TOKEN_POLL_URL = ALLSTACKIN_BASE_URL + "/api/native/poll";
const DEVICE_FILE = path.join(__dirname, ".facebot-device.json");
const TOKEN_CACHE_FILE = path.join(__dirname, ".facebot-token.json");

function obterOuCriarDeviceId() {
  try {
    if (fs.existsSync(DEVICE_FILE)) {
      const data = JSON.parse(fs.readFileSync(DEVICE_FILE, "utf8"));
      if (data && typeof data.deviceId === "string" && /^[a-f0-9]{64}$/i.test(data.deviceId)) {
        return data.deviceId;
      }
    }
  } catch (e) {}
  const crypto = require("crypto");
  const deviceId = crypto.randomBytes(32).toString("hex");
  try { fs.writeFileSync(DEVICE_FILE, JSON.stringify({ deviceId, createdAt: new Date().toISOString() }, null, 2)); } catch (e) {}
  return deviceId;
}

function abrirNoNavegador(url) {
  try {
    const { exec } = require("child_process");
    const cmd = process.platform === "win32"
      ? 'start "" "' + url.replace(/"/g, '""') + '"'
      : process.platform === "darwin"
        ? 'open "' + url.replace(/"/g, '\"') + '"'
        : 'xdg-open "' + url.replace(/"/g, '\"') + '"';
    exec(cmd, () => {});
  } catch (e) {}
}

function carregarTokenSalvo() {
  try {
    if (fs.existsSync(TOKEN_CACHE_FILE)) {
      const data = JSON.parse(fs.readFileSync(TOKEN_CACHE_FILE, "utf8"));
      if (data && typeof data.token === "string" && data.token.trim()) return data.token.trim();
    }
  } catch (e) {}
  return "";
}

function salvarTokenLocal(token) {
  try {
    fs.writeFileSync(TOKEN_CACHE_FILE, JSON.stringify({ token: String(token).trim(), savedAt: new Date().toISOString() }, null, 2));
  } catch (e) {
    console.log("[WARN] Não foi possível salvar o token localmente: " + e.message);
  }
}

function limparTokenLocal() {
  try { if (fs.existsSync(TOKEN_CACHE_FILE)) fs.unlinkSync(TOKEN_CACHE_FILE); } catch (e) {}
}

async function validarTokenNaApi(token) {
  const response = await fetch(TOKEN_API_URL, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + token.trim(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({})
  });

  const bodyText = await response.text().catch(() => "");
  let body = null;
  try { body = JSON.parse(bodyText); } catch (e) { body = null; }
  return { ok: response.ok, status: response.status, body, bodyText };
}

async function autenticarComDiscord() {
  let deviceId = obterOuCriarDeviceId();
  const deviceName = (process.env.COMPUTERNAME || process.env.HOSTNAME || "Windows") + " - FaceBOT CMD";
  let tentativasDevice = 0;

  while (tentativasDevice <= 3) {
    tentativasDevice++;

    console.log("[INFO] Iniciando login com Discord...");

    const startResp = await fetch(TOKEN_START_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId, deviceName, platform: "windows" })
    });

    const startText = await startResp.text();
    let startData;
    try { startData = JSON.parse(startText); } catch (e) { startData = null; }

    if (!startResp.ok || !startData || !startData.deviceCode || !startData.userCode) {
      throw new Error("Falha ao iniciar pareamento: " + (startText || startResp.status));
    }

    const verificationUrl = startData.verificationUrl || (ALLSTACKIN_BASE_URL + "/?device=" + startData.userCode);
    const intervaloMs = Math.max(3, Number(startData.interval) || 5) * 1000;
    const expiraEmMs = Math.max(60, Number(startData.expiresIn) || 300) * 1000;
    const inicio = Date.now();

    console.log("");
    console.log("==========================================");
    console.log("[LOGIN] Código de confirmação: " + startData.userCode);
    console.log("[LOGIN] Abra e confirme no Discord: " + verificationUrl);
    console.log("==========================================");
    console.log("[INFO] Abrindo navegador para confirmação...");
    abrirNoNavegador(verificationUrl);
    console.log("[INFO] Aguardando confirmação no Discord (expira em " + Math.round(expiraEmMs / 1000) + "s)...");

    while (Date.now() - inicio < expiraEmMs) {
      await new Promise((r) => setTimeout(r, intervaloMs));

      let pollResp;
      let pollText = "";
      let pollData = null;
      try {
        pollResp = await fetch(TOKEN_POLL_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ deviceCode: startData.deviceCode, deviceId })
        });
        pollText = await pollResp.text();
        try { pollData = JSON.parse(pollText); } catch (e) { pollData = null; }
      } catch (e) {
        console.log("[WARN] Falha ao consultar status do login: " + e.message);
        continue;
      }

      const status = (pollData && (pollData.status || pollData.state || pollData.code)) || "";
      const token =
        (pollData && (pollData.accessToken || pollData.access_token || pollData.token || pollData.nativeToken || pollData.sessionToken)) ||
        "";

      if (token) {
        console.log("[SUCESSO] Login confirmado pelo Discord!");
        return String(token);
      }

      if (status === "pending" || status === "authorization_pending" || pollResp.status === 202) {
        const restante = Math.max(0, Math.round((expiraEmMs - (Date.now() - inicio)) / 1000));
        console.log("[INFO] Aguardando confirmação... (" + restante + "s restantes)");
        continue;
      }

      if (status === "expired" || status === "expired_token") {
        throw new Error("Código expirou. Tente novamente.");
      }

      if (status === "denied" || status === "access_denied" || status === "cancelled") {
        throw new Error("Login negado/cancelado no Discord.");
      }

      if (!pollResp.ok) {
        const errMsg = pollText || "sem detalhes";
        if (pollResp.status === 403 && /DEVICE_BOUND|Dispositivo n[ãa]o autorizado|redefinido/i.test(errMsg)) {
          try { if (fs.existsSync(DEVICE_FILE)) fs.unlinkSync(DEVICE_FILE); } catch (e) {}
          throw new Error(
            "Dispositivo não autorizado no servidor (DEVICE_BOUND). " +
            "Isso significa que sua conta AllStackin precisa liberar este dispositivo. " +
            "Peça à equipe para redefinir/liberar o dispositivo (ex.: /dispositivo redefinir) e tente novamente. " +
            "Detalhe: " + errMsg
          );
        }
        throw new Error("Erro ao consultar login (Status " + pollResp.status + "): " + errMsg);
      }
    }

    // Se chegou aqui com break por DEVICE_BOUND, o while externo reinicia com novo deviceId
    // Se chegou aqui por expiração de tempo sem break, lança erro
    if (tentativasDevice >= 3) {
      throw new Error("Tempo esgotado aguardando confirmação no Discord.");
    }
  }

  throw new Error("Falha ao autenticar pelo Discord após várias tentativas.");
}

const CONFIG = {
  timeout: 180000,
  navigationTimeout: 180000,
  headless: false,
  cdpEndpoint: "http://localhost:9223",
  tempoTrocarConta: 5000,
  tempoCriacaoManual: 5000,
  tempoFechar: 5000,
  urlOportunidados: "https://app.oportunidados.com.br/brazilian_companies/",
  urlBusinessSettings: "https://business.facebook.com/",
  numeroVirtualUrl: "https://app.numero-virtual.com/",
  urlReceita: "https://solucoes.receita.fazenda.gov.br/Servicos/cnpjreva/",
  pastaPDFs: path.join(__dirname, "pdfs"),
};

const ARQUIVO_EMPRESAS_USADAS = path.join(__dirname, "empresasUsadas.txt");

// Alvo exato: <button class="btn btn-primary"><i class="fas fa-search"></i> Consultar </button>
// Exclui de cara o <button name="qsa"><i class="fas fa-users"></i> Consultar QSA </button>
const SELETOR_BOTAO_CONSULTAR = 'button.btn.btn-primary:not([name="qsa"])';

const SELETOR_BOTAO_CRIAR_PORTFOLIO =
  'div[role="button"][data-surface*="scope_selector_create_biz_portfolio_button"]';

const MAX_RODADAS_CLIQUE = 200;
const MAX_TENTATIVAS_HABILITAR = 180;

const MAX_RODADAS_ETAPA13 = 10;
const JANELA_TENTATIVA_ETAPA13 = 5000;

const SELETOR_TBODY_NUMEROS = 'section[data-tour="activations-table"] tbody';
const SELETOR_SPAN_NUMERO = '[data-tour="activation-number"] span[data-loc="client/src/pages/StoreCatalog.tsx:39"]';
const SELETOR_BOTAO_COPIAR_SMS = '[data-tour="sms-column"] button:has(svg.lucide-copy)';
const SELETOR_SPAN_CODIGO_SMS = '[data-tour="sms-code-received"]';
const SELETOR_BOTAO_CONCLUIR = 'button[data-loc="client/src/pages/StoreCatalog.tsx:1035"]';

// ==========================================
// LIMITE DE NEGÓCIOS
// ==========================================

// Texto comparado sobre innerText normalizado (sem acentos, minúsculo)
const REGEX_LIMITE_NEGOCIOS = "limite atingido para o numero de negocios";
const REGEX_LIMITE_PORTFOLIO = "voce atingiu o limite do seu portfolio empresarial";

// Janela em que se espera o limite aparecer após o clique em Criar
const TEMPO_DETECCAO_LIMITE = 60000;

// Trava de segurança: número de falhas seguidas antes de encerrar
const MAX_FALHAS_CONSECUTIVAS = 3;

// ==========================================
// DESAFIO HUMANO / reCAPTCHA
// ==========================================

// <button class="rc-button-default goog-inline-block" title="" value="" id="recaptcha-verify-button" tabindex="0">Verify</button>
const SELETOR_RECAPTCHA_VERIFY = "#recaptcha-verify-button";

const JANELA_DETECCAO_VERIFY = 3000;

// Janela em que se espera o Avançar habilitar antes de partir para o Verify
const TEMPO_AVANCAR_DIRETO = 8000;

const TEMPO_MAX_VERIFY_HABILITAR = 30000;
const TEMPO_MAX_DESAFIO_HUMANO = 90000;

// Texto do desafio, comparado sobre innerText normalizado (sem acentos, minúsculo)
// "Ajude-nos a confirmar que é você"
const REGEX_DESAFIO_HUMANO = "ajude.?nos a confirmar que e voce";

const TEXTO_ETAPA13 = /minha empresa n[ãa]o est[áa] na lista/i;

const NOME_CRIACAO_MANUAL = "Criação manual de portfólio empresarial";

// ==========================================
// RECEITA FEDERAL / hCAPTCHA
// ==========================================

const SELETOR_TOKEN_HCAPTCHA =
  'textarea[name="h-captcha-response"], textarea#h-captcha-response, textarea[name="g-recaptcha-response"]';

const REGEX_ERRO_CAPTCHA = "erro ao validar captcha";

// ==========================================
// ESTADO COMPARTILHADO ENTRE AS PASSAGENS
// ==========================================

const ESTADO = {
  smsFalhou: false,
  ddd: null,
  context: null,
  numeroAtual: null,
  paginaVirtual: null,
  linhaNumero: null,
};

if (!fs.existsSync(CONFIG.pastaPDFs)) {
  fs.mkdirSync(CONFIG.pastaPDFs, { recursive: true });
}

function resetarEstadoCiclo() {
  ESTADO.smsFalhou = false;
  ESTADO.ddd = null;
  ESTADO.numeroAtual = null;
  ESTADO.paginaVirtual = null;
  ESTADO.linhaNumero = null;
}

// ==========================================
// CONTROLE DE EMPRESAS USADAS
// ==========================================

/**
 * Gera a chave de comparação do nome: sem acento, sem caractere invisível,
 * sem "Ver Perfil", sem pontuação, com espaços colapsados e minúsculo.
 * Assim o nome lido da tabela casa com o que foi gravado no .txt.
 */
function normalizarNomeEmpresa(nome) {
  return String(nome || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, " ")
    .replace(/\bver\s+perfil\b/gi, " ")
    .replace(/[^a-z0-9 ]/gi, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function limparNomeEmpresa(nome) {
  return String(nome || "")
    .replace(/\bver\s+perfil\b/gi, "")
    .replace(/[\u00A0\u200B-\u200D\uFEFF]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Lê o .txt e devolve dois conjuntos: nomes normalizados e CNPJs (só dígitos).
 * Aceita tanto linhas antigas ("Nome") quanto o formato novo ("Nome | CNPJ").
 */
function carregarEmpresasUsadas() {
  const nomes = new Set();
  const cnpjs = new Set();

  try {
    if (fs.existsSync(ARQUIVO_EMPRESAS_USADAS)) {
      const conteudo = fs.readFileSync(ARQUIVO_EMPRESAS_USADAS, "utf8");

      for (const linha of conteudo.split(/\r?\n/)) {
        const texto = linha.trim();
        if (!texto) continue;

        const partes = texto.split("|").map(p => p.trim());

        if (partes[0]) {
          const nomeNormalizado = normalizarNomeEmpresa(partes[0]);
          if (nomeNormalizado) nomes.add(nomeNormalizado);
        }

        for (const parte of partes) {
          const digitos = parte.replace(/\D/g, "");
          if (digitos.length === 14) cnpjs.add(digitos);
        }
      }
    }
  } catch (e) {
    console.log("[WARN] Erro ao carregar empresas usadas: " + e.message);
  }

  return { nomes, cnpjs };
}

function salvarEmpresaUsada(nomeEmpresa, cnpj) {
  try {
    const nomeLimpo = limparNomeEmpresa(nomeEmpresa);
    const digitos = digitosCnpj(cnpj);

    const { nomes, cnpjs } = carregarEmpresasUsadas();

    const nomeNormalizado = normalizarNomeEmpresa(nomeLimpo);

    const jaExiste =
      (nomeNormalizado && nomes.has(nomeNormalizado)) ||
      (digitos.length === 14 && cnpjs.has(digitos));

    if (jaExiste) {
      console.log("[INFO] Empresa já constava em empresasUsadas.txt: " + nomeLimpo);
      return;
    }

    const linha = digitos.length === 14
      ? nomeLimpo + " | " + formatarCnpj(digitos)
      : nomeLimpo;

    fs.appendFileSync(ARQUIVO_EMPRESAS_USADAS, linha + "\n");
    console.log("[INFO] Empresa salva em empresasUsadas.txt: " + linha);
  } catch (e) {
    console.log("[ERRO] Falha ao salvar empresa usada: " + e.message);
  }
}

function empresaJaUsada(nomeEmpresa, cnpj) {
  const { nomes, cnpjs } = carregarEmpresasUsadas();

  const nomeNormalizado = normalizarNomeEmpresa(nomeEmpresa);

  if (nomeNormalizado && nomes.has(nomeNormalizado)) return true;

  const digitos = digitosCnpj(cnpj);

  if (digitos.length === 14 && cnpjs.has(digitos)) return true;

  return false;
}

// ==========================================
// HELPERS
// ==========================================

async function aguardar(page, ms) {
  if (!page || page.isClosed()) return;
  try { await page.waitForTimeout(ms); } catch (e) { console.log("[WARN] aguardar erro: " + e.message); }
}

/**
 * Ativa a aba e desminimiza a janela do Chrome.
 * Sem isso, aba em segundo plano fica com document.visibilityState = "hidden",
 * o Chromium congela requestAnimationFrame e o hCaptcha nunca conclui o desafio
 * (token vazio -> "Erro ao validar captcha").
 */
async function ativarAba(page) {
  if (!page || page.isClosed()) return;

  try { await page.bringToFront(); } catch (e) { /* ignora */ }

  try {
    const client = await page.context().newCDPSession(page);
    const info = await client.send("Browser.getWindowForTarget").catch(() => null);

    if (info && info.windowId) {
      await client.send("Browser.setWindowBounds", {
        windowId: info.windowId,
        bounds: { windowState: "maximized" },
      }).catch(() => {});
    }

    await client.detach().catch(() => {});
  } catch (e) {
    // CDP indisponível: segue com o bringToFront
  }

  await page
    .waitForFunction(() => document.visibilityState === "visible", null, { timeout: 15000 })
    .catch(() => {});

  try { await page.evaluate(() => window.focus()); } catch (e) { /* ignora */ }
}

// ==========================================
// PAUSA (funciona com e sem TTY)
// ==========================================

let _facebotPausaResolve = null;
let _facebotPausaBuffer = "";
let _facebotPausaTimer = null;

function _resolverPausa(valor) {
  if (!_facebotPausaResolve) return;

  const resolver = _facebotPausaResolve;
  _facebotPausaResolve = null;

  if (_facebotPausaTimer) {
    clearInterval(_facebotPausaTimer);
    _facebotPausaTimer = null;
  }

  resolver(valor);
}

if (process.stdin && typeof process.stdin.on === "function") {
  process.stdin.setEncoding("utf8");

  process.stdin.on("data", (chunk) => {
    _facebotPausaBuffer += chunk;

    let idx;
    while ((idx = _facebotPausaBuffer.indexOf(String.fromCharCode(10))) !== -1) {
      const linha = _facebotPausaBuffer.slice(0, idx).trim();
      _facebotPausaBuffer = _facebotPausaBuffer.slice(idx + 1);

      if (!_facebotPausaResolve) continue;

      const normal = linha.toLowerCase().replace(/\s+/g, "");

      if (
        linha === "__FACEBOT_CONTINUAR__" ||
        normal === "continuar" ||
        normal === "enter" ||
        normal === "ok" ||
        linha === ""
      ) {
        _resolverPausa(true);
      } else if (linha === "__FACEBOT_CANCELAR__" || normal === "cancelar") {
        _resolverPausa(false);
      }
    }
  });
}

/**
 * Pausa a automação e espera liberação humana.
 * Aceita: ENTER no terminal, "continuar", ou o marcador __FACEBOT_CONTINUAR__ do launcher.
 * Nunca resolve sozinho — só continua quando alguém manda.
 */
function pausar(mensagem) {
  const texto = mensagem || "Acao necessaria. Clique em Continuar.";

  return new Promise((resolve) => {
    _facebotPausaResolve = resolve;

    const payload = JSON.stringify({ mensagem: texto });
    process.stdout.write("__FACEBOT_PAUSA__" + payload + String.fromCharCode(10));

    console.log(String.fromCharCode(10) + ">>> " + texto);
    console.log(">>> Pressione ENTER aqui (ou envie __FACEBOT_CONTINUAR__) para prosseguir.");

    let segundos = 0;
    _facebotPausaTimer = setInterval(() => {
      segundos += 30;
      console.log(">>> Ainda aguardando liberacao (" + segundos + "s)...");
    }, 30000);
  });
}

const pausaViaUI = pausar;

async function aguardarEnter() {
  await pausar("Aplique o filtro de pesquisa manualmente no navegador e clique em Continuar.");
}

// ==========================================
// CONEXÃO CDP
// ==========================================

/**
 * Verifica se há um Chrome com CDP respondendo no endpoint.
 */
async function endpointVivo(base) {
  try {
    const alvo = String(base).replace(/\/+$/, "") + "/json/version";
    const controlador = new AbortController();
    const timer = setTimeout(() => controlador.abort(), 1500);

    const resposta = await fetch(alvo, { signal: controlador.signal });
    clearTimeout(timer);

    return resposta.ok;
  } catch (e) {
    return false;
  }
}

/**
 * Procura um Chrome com CDP vivo, priorizando o endpoint do CONFIG (9223).
 * Ignora porta/contexto do launcher quando eles apontam para outro navegador:
 * o script sempre tenta usar o Chrome que o usuário abriu.
 */
async function conectarCDP(config) {
  const candidatos = [];

  const adicionar = (url) => {
    if (!url) return;
    const normal = String(url).replace(/\/+$/, "");
    if (!candidatos.includes(normal)) candidatos.push(normal);
  };

  adicionar(CONFIG.cdpEndpoint);

  if (config && config.cdpPort) adicionar("http://127.0.0.1:" + config.cdpPort);
  if (process.env.FACEBOT_CDP_PORT) adicionar("http://127.0.0.1:" + process.env.FACEBOT_CDP_PORT);
  adicionar(process.env.FACEBOT_CDP_ENDPOINT);
  adicionar("http://127.0.0.1:9222");

  console.log("[INFO] Endpoints candidatos: " + candidatos.join(", "));

  for (const endpoint of candidatos) {
    if (!(await endpointVivo(endpoint))) {
      console.log("[INFO] Sem CDP em " + endpoint);
      continue;
    }

    try {
      const browser = await chromium.connectOverCDP(endpoint);
      const context = browser.contexts()[0] || await browser.newContext({ viewport: null });
      console.log("[SUCESSO] Conectado em " + endpoint);
      return { browser, context, endpoint };
    } catch (e) {
      console.log("[WARN] Falha ao conectar em " + endpoint + ": " + e.message);
    }
  }

  return null;
}

function gerarAleatorio(maxLength = 8) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let result = "";
  const length = Math.floor(Math.random() * maxLength) + 4;
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

async function aguardarElemento(page, seletor, timeout = 30000) {
  try {
    await page.waitForSelector(seletor, { state: "visible", timeout });
    return page.locator(seletor).first();
  } catch (e) {
    console.log("[WARN] Elemento não encontrado: " + seletor);
    return null;
  }
}

async function preencherCampo(page, indice, valor, nome) {
  const inputs = page.locator('input[type="text"]:visible');

  if (await inputs.count() <= indice) {
    throw new Error("Campo " + nome + " não encontrado no índice " + indice);
  }

  await inputs.nth(indice).fill(valor);
  console.log("[INFO] " + nome + ": " + (valor || "(vazio)"));
  await aguardar(page, 400);
}

async function clicarComHover(page, alvo) {
  await alvo.scrollIntoViewIfNeeded().catch(() => {});
  await aguardar(page, 250);

  const box = await alvo.boundingBox().catch(() => null);

  if (box) {
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
    await aguardar(page, 250);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
  } else {
    await alvo.click({ force: true }).catch(() => {});
  }
}

async function clicarForcado(page, alvo) {
  await alvo.scrollIntoViewIfNeeded().catch(() => {});
  await aguardar(page, 200);

  await alvo.click({ force: true, timeout: 15000 }).catch(async () => {
    const caixa = await alvo.boundingBox().catch(() => null);
    if (caixa) {
      await page.mouse.click(caixa.x + caixa.width / 2, caixa.y + caixa.height / 2).catch(() => {});
    }
  });
}

async function esperarUrlContem(page, trecho, timeout = 10000) {
  const limite = Date.now() + timeout;

  while (Date.now() < limite) {
    if (page.url().includes(trecho)) return true;
    await aguardar(page, 300);
  }

  return page.url().includes(trecho);
}

async function dumpEstado(page, prefixo) {
  try {
    const arquivo = path.join(CONFIG.pastaPDFs, `${prefixo}_${Date.now()}.png`);
    await page.screenshot({ path: arquivo });
    console.log("[INFO] Screenshot salvo:", arquivo);
  } catch (e) {
    // ignora
  }

  try {
    const textos = await page.evaluate(() => {
      const out = [];
      document
        .querySelectorAll('[role="button"], button, h1, h2, h3, label, span')
        .forEach((el) => {
          const t = (el.innerText || "").trim();
          if (t && t.length <= 80 && out.length < 60) out.push(t);
        });
      return [...new Set(out)];
    });
    console.log("[INFO] Textos visíveis na tela:", textos.join(" | "));
  } catch (e) {
    // ignora
  }
}

async function elementoHabilitado(el) {
  const ariaDisabled = await el.getAttribute("aria-disabled").catch(() => null);
  const disabled = await el.getAttribute("disabled").catch(() => null);

  if (ariaDisabled === "true") return false;
  if (disabled !== null) return false;

  return await el.isEnabled().catch(() => false);
}

async function esperarElementoHabilitado(el, timeout = 5000) {
  const inicio = Date.now();

  while (Date.now() - inicio < timeout) {
    if (await elementoHabilitado(el)) return true;
    await aguardar(el.page(), 300);
  }

  return false;
}

/**
 * Fecha todas as abas do contexto, exceto a aba informada.
 * Usada para encerrar o ciclo e voltar ao Oportunidados.
 */
async function fecharAbasExtras(context, manter = null) {
  const paginas = context.pages();

  for (const p of paginas) {
    if (manter && p === manter) continue;
    if (p.isClosed()) continue;

    let url = "";
    try { url = p.url(); } catch (e) { url = ""; }

    try {
      await p.close();
      console.log("[INFO] Aba fechada: " + (url || "(sem url)"));
    } catch (e) {
      console.log("[WARN] Falha ao fechar aba: " + e.message);
    }
  }

  if (manter && !manter.isClosed()) {
    await manter.bringToFront().catch(() => {});
  }
}

// ==========================================
// DESAFIO HUMANO: DETECÇÃO, AVANÇAR E VERIFY
// ==========================================

/**
 * Verifica se o texto "Ajude-nos a confirmar que é você" está na tela.
 * Compara sobre innerText normalizado (sem acentos / minúsculo).
 */
async function desafioHumanoVisivel(page) {
  try {
    return await page.evaluate((fonte) => {
      const re = new RegExp(fonte, "i");
      const texto = (document.body && document.body.innerText) || "";
      const normalizado = texto
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
      return re.test(normalizado);
    }, REGEX_DESAFIO_HUMANO);
  } catch (e) {
    return false;
  }
}

/**
 * Verifica se a mensagem de limite de negócios está na tela.
 * Compara sobre innerText normalizado (sem acentos / minúsculo).
 */
async function limiteNegociosVisivel(page) {
  try {
    return await page.evaluate((fontes) => {
      const texto = (document.body && document.body.innerText) || "";
      const normalizado = texto
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase();
      return fontes.some((f) => normalizado.includes(f));
    }, [REGEX_LIMITE_NEGOCIOS, REGEX_LIMITE_PORTFOLIO]);
  } catch (e) {
    return false;
  }
}

/**
 * Procura o botão Verify do reCAPTCHA por até `janelaMs`,
 * varrendo todos os frames (o reCAPTCHA roda dentro de iframe).
 * Retorna um Locator visível ou null.
 */
async function localizarBotaoVerify(page, janelaMs = JANELA_DETECCAO_VERIFY) {
  const limite = Date.now() + janelaMs;

  do {
    let frames = [];
    try {
      frames = page.frames();
    } catch (e) {
      frames = [];
    }

    for (const frame of frames) {
      try {
        if (frame.isDetached()) continue;
      } catch (e) {
        continue;
      }

      const candidatos = frame.locator(SELETOR_RECAPTCHA_VERIFY);
      const quantidade = await candidatos.count().catch(() => 0);

      for (let i = quantidade - 1; i >= 0; i--) {
        const candidato = candidatos.nth(i);
        if (await candidato.isVisible().catch(() => false)) return candidato;
      }
    }

    await aguardar(page, 250);
  } while (Date.now() < limite);

  return null;
}

/**
 * Retorna um botão Avançar visível E habilitado (div[role=button] ou button),
 * ou null se não houver nenhum utilizável agora.
 */
async function localizarAvancarHabilitado(page) {
  const listas = [
    page.locator('div[role="button"][aria-label="Avançar"]'),
    page.getByRole("button", { name: "Avançar", exact: true }),
  ];

  for (const lista of listas) {
    const quantidade = await lista.count().catch(() => 0);

    for (let i = quantidade - 1; i >= 0; i--) {
      const candidato = lista.nth(i);

      if (!(await candidato.isVisible().catch(() => false))) continue;
      if (!(await elementoHabilitado(candidato))) continue;

      return candidato;
    }
  }

  return null;
}

/**
 * Espera o Avançar ficar habilitado de forma estável dentro da janela.
 * Retorna o Locator pronto para clique ou null.
 */
async function esperarAvancarHabilitadoEstavel(page, janelaMs) {
  const limite = Date.now() + janelaMs;

  while (Date.now() < limite) {
    const avancar = await localizarAvancarHabilitado(page);

    if (avancar) {
      await aguardar(page, 250);
      const confirmacao = await localizarAvancarHabilitado(page);
      if (confirmacao) return confirmacao;
    }

    await aguardar(page, 250);
  }

  return null;
}

/**
 * Espera o Verify aparecer E habilitar dentro da janela.
 * Retorna o Locator pronto para clique ou null.
 */
async function esperarVerifyHabilitado(page, janelaMs) {
  const limite = Date.now() + janelaMs;

  while (Date.now() < limite) {
    const verify = await localizarBotaoVerify(page, 300);

    if (verify) {
      if (await elementoHabilitado(verify)) return verify;
      await aguardar(page, 400);
      continue;
    }

    await aguardar(page, 400);
  }

  return null;
}

/**
 * Trata o desafio humano ("Ajude-nos a confirmar que é você").
 *
 * Ordem de atuação:
 *   1) Se o Avançar habilitar, clica nele direto — sem olhar o Verify;
 *   2) Se o Avançar não habilitar na janela, espera o Verify habilitar e clica;
 *   3) Depois do Verify, volta a esperar o Avançar habilitar e clica;
 *   4) Repete enquanto o desafio continuar na tela, até o tempo máximo.
 */
async function tratarDesafioHumano(page, janelaMs = JANELA_DETECCAO_VERIFY) {
  const inicioDeteccao = Date.now();
  let detectado = false;

  while (Date.now() - inicioDeteccao < janelaMs) {
    if (await desafioHumanoVisivel(page)) {
      detectado = true;
      break;
    }

    if (await localizarBotaoVerify(page, 150)) {
      detectado = true;
      break;
    }

    await aguardar(page, 250);
  }

  if (!detectado) return false;

  console.log("\n[ETAPA] DESAFIO \"AJUDE-NOS A CONFIRMAR QUE É VOCÊ\" DETECTADO");
  console.log("[INFO] Se o Avançar habilitar, clico direto nele; se não, espero o Verify e depois o Avançar.");

  const limiteTotal = Date.now() + TEMPO_MAX_DESAFIO_HUMANO;

  let cliquesAvancarSemEfeito = 0;
  let jaAvisouVerify = false;
  let tentativasVerify = 0;

  while (Date.now() < limiteTotal) {

    // ==========================================
    // 1) AVANÇAR HABILITADO -> CLIQUE DIRETO
    // ==========================================

    const forcarVerify = cliquesAvancarSemEfeito >= 2;
    const janelaAvancar = forcarVerify ? 1200 : TEMPO_AVANCAR_DIRETO;

    const avancar = await esperarAvancarHabilitadoEstavel(page, janelaAvancar);

    if (avancar) {
      await clicarForcado(page, avancar);
      console.log("[SUCESSO] Avançar do desafio clicado!");
      await aguardar(page, 2000);

      if (!(await desafioHumanoVisivel(page))) {
        console.log("[SUCESSO] Desafio concluído.");
        return true;
      }

      // Ainda na tela: se o clique não tirou o desafio, conta como tentativa sem efeito
      cliquesAvancarSemEfeito++;
      console.log("[INFO] Desafio ainda na tela após o clique (" + cliquesAvancarSemEfeito + ").");
      continue;
    }

    // ==========================================
    // 2) AVANÇAR NÃO HABILITOU -> VERIFY
    // ==========================================

    if (!jaAvisouVerify) {
      console.log("[INFO] Avançar não habilitou. Aguardando o Verify habilitar...");
      jaAvisouVerify = true;
    }

    const verify = await esperarVerifyHabilitado(page, TEMPO_MAX_VERIFY_HABILITAR);

    if (verify) {
      tentativasVerify++;
      await clicarForcado(page, verify);
      console.log("[SUCESSO] Verify clicado (tentativa " + tentativasVerify + ")!");
      await aguardar(page, 2500);

      if (!(await desafioHumanoVisivel(page))) {
        console.log("[SUCESSO] Desafio concluído após o Verify.");
        return true;
      }

      // Depois do Verify, libera de novo a tentativa direta pelo Avançar
      cliquesAvancarSemEfeito = 0;
      continue;
    }

    console.log("[WARN] Verify não habilitou nesta janela.");

    // ==========================================
    // 3) NEM AVANÇAR NEM VERIFY: VERIFICA SE O DESAFIO SAIU
    // ==========================================

    if (!(await desafioHumanoVisivel(page))) {
      const avancarFinal = await localizarAvancarHabilitado(page);
      if (avancarFinal) {
        await clicarForcado(page, avancarFinal);
        console.log("[SUCESSO] Avançar final clicado.");
      }
      console.log("[INFO] Desafio saiu da tela.");
      return true;
    }

    await aguardar(page, 500);
  }

  console.log("[WARN] Desafio não resolvido no tempo esperado. Seguindo mesmo assim.");
  return false;
}

/**
 * Ponto único de verificação, chamado antes de seguir para a próxima etapa.
 * Espera a janela de 3s para o desafio/Verify aparecer e resolve se aparecer.
 */
async function tratarRecaptchaVerify(page, janelaMs = JANELA_DETECCAO_VERIFY) {
  return await tratarDesafioHumano(page, janelaMs);
}

// ==========================================
// FORMATAÇÃO CNPJ / TELEFONE
// ==========================================

function formatarCnpj(valor) {
  const digitos = String(valor || "").replace(/\D/g, "");
  if (digitos.length !== 14) return String(valor || "").trim();
  return digitos.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
}

function digitosCnpj(valor) {
  return String(valor || "").replace(/\D/g, "");
}

// Remove o código do país (55) do início, quando presente
function removerDDI(digitos) {
  const d = String(digitos || "").replace(/\D/g, "");
  if (d.length >= 12 && d.startsWith("55")) return d.slice(2);
  return d;
}

// Formata no padrão (DD) 9XXXX-XXXX / (DD) XXXX-XXXX, sem DDI.
// Aceita o DDD como segundo argumento ou deduz dos 2 primeiros dígitos.
function formatarTelefone(numero, ddd) {
  let d = removerDDI(numero);
  let dddFinal = String(ddd || "").replace(/\D/g, "");

  if (dddFinal) {
    if (d.startsWith(dddFinal) && d.length > dddFinal.length) {
      d = d.slice(dddFinal.length);
    }
  } else if (d.length >= 10) {
    dddFinal = d.slice(0, 2);
    d = d.slice(2);
  }

  if (!dddFinal) return d;
  if (d.length === 9) return "(" + dddFinal + ") " + d.slice(0, 5) + "-" + d.slice(5);
  if (d.length === 8) return "(" + dddFinal + ") " + d.slice(0, 4) + "-" + d.slice(4);
  return "(" + dddFinal + ") " + d;
}

// ==========================================
// DDD E ESTADOS
// ==========================================

const dddPorEstado = {
  AC: "68", AL: "82", AP: "96", AM: "92", BA: "71", CE: "85", DF: "61",
  ES: "27", GO: "62", MA: "98", MT: "65", MS: "67", MG: "31", PA: "91",
  PB: "83", PR: "41", PE: "81", PI: "86", RJ: "21", RN: "84", RS: "51",
  RO: "69", RR: "95", SC: "48", SP: "11", SE: "79", TO: "63",
};

const estadosMap = {
  AC: "Acre", AL: "Alagoas", AP: "Amapá", AM: "Amazonas", BA: "Bahia",
  CE: "Ceará", DF: "Distrito Federal", ES: "Espírito Santo", GO: "Goiás",
  MA: "Maranhão", MT: "Mato Grosso", MS: "Mato Grosso do Sul", MG: "Minas Gerais",
  PA: "Pará", PB: "Paraíba", PR: "Paraná", PE: "Pernambuco", PI: "Piauí",
  RJ: "Rio de Janeiro", RN: "Rio Grande do Norte", RS: "Rio Grande do Sul",
  RO: "Rondônia", RR: "Roraima", SC: "Santa Catarina", SP: "São Paulo",
  SE: "Sergipe", TO: "Tocantins",
};

function interpretarEndereco(endereco) {
  const texto = String(endereco || "").replace(/\s+/g, " ").trim();
  const partes = texto.split(",").map(p => p.trim()).filter(Boolean);

  const rua = partes[0] || "";
  const bairro = partes[1] || "";

  const cepMatch = texto.match(/CEP:\s*([\d.\-]+)/i) || texto.match(/\b\d{5}-?\d{3}\b/);
  const cep = cepMatch ? cepMatch[1].replace(/\./g, "") : "";

  const semCep = texto
    .replace(/CEP:\s*[\d.\-]+/i, "")
    .replace(/\b\d{5}-?\d{3}\b/, "");

  const partesSemCep = semCep.split(",").map(p => p.trim()).filter(Boolean);
  const cidadeEstado = partesSemCep[partesSemCep.length - 1] || "";
  const separador = cidadeEstado.match(/^(.*?)\s*[-/]\s*([A-Za-z]{2})\s*$/);

  const cidade = separador ? separador[1].trim() : cidadeEstado.trim();
  const estadoSigla = separador ? separador[2].trim().toUpperCase() : "";
  const estadoNome = estadosMap[estadoSigla] || estadoSigla;

  let ddd = dddPorEstado[estadoSigla];
  if (!ddd) {
    ddd = "11";
    console.log("[WARN] DDD não configurado para o estado '" + estadoSigla + "'. Usando fallback 11.");
  }

  return { rua, bairro, cep, cidade, estadoSigla, estadoNome, ddd };
}

// ==========================================
// EXTRAÇÃO NO OPORTUNIDADOS
// ==========================================

async function extrairEmpresas(page) {
  console.log("\n=== EXTRAINDO EMPRESAS DA TABELA ===");

  const empresas = await page.evaluate(() => {
    let linhas = document.querySelectorAll("tr[aria-rowindex]");
    if (linhas.length === 0) linhas = document.querySelectorAll("tbody tr.cursor-pointer");
    if (linhas.length === 0) linhas = document.querySelectorAll("table tbody tr");
    if (linhas.length === 0) linhas = document.querySelectorAll("tr.cursor-pointer");

    const resultado = [];

    linhas.forEach((linha, index) => {
      try {
        const rowIndex = linha.getAttribute("aria-rowindex") || index + 1;

        const linkRazaoSocial = linha.querySelector("a.razao-social-link");
        const nomeEmpresa = linkRazaoSocial ? linkRazaoSocial.innerText.trim() : "";

        const cnpjElement = linha.querySelector('[id^="cnpj"]');
        const cnpj = cnpjElement ? cnpjElement.innerText.trim() : "";

        let site = "";
        const globeIcon = linha.querySelector("i.bi-globe");

        if (globeIcon) {
          const parentSpan = globeIcon.closest("span");
          if (parentSpan) {
            const nextSpan = parentSpan.nextElementSibling;
            if (nextSpan) {
              const linkSite = nextSpan.querySelector("a");
              if (linkSite && linkSite.href) site = linkSite.href;
            }
          }
        }

        if (!site) {
          const todosLinks = linha.querySelectorAll("a[href]");
          for (const link of todosLinks) {
            const href = link.href;
            if (href && !href.includes("oportunidados.com.br") && !href.includes("brazilian_companies")
              && (href.startsWith("http://") || href.startsWith("https://"))) {
              site = href;
              break;
            }
          }
        }

        if (!site && globeIcon) {
          const container = globeIcon.closest("div.d-flex");
          if (container) {
            const linkNoContainer = container.querySelector('a[href^="http"]');
            if (linkNoContainer) site = linkNoContainer.href;
          }
        }

        const phoneIcon = linha.querySelector("i.bi-telephone-fill");
        let telefone = "";
        if (phoneIcon) {
          const spanTelefone = phoneIcon.closest("div").querySelector("span");
          if (spanTelefone) telefone = spanTelefone.innerText.trim();
        }

        const emailIcon = linha.querySelector("i.bi-envelope-fill");
        let email = "";
        if (emailIcon) {
          const spanEmail = emailIcon.closest("div").querySelector("span.word-break");
          if (spanEmail) email = spanEmail.innerText.trim().split("\n")[0];
        }

        let endereco = "";
        const geoIcon = linha.querySelector("i.bi-geo-alt-fill");
        if (geoIcon) {
          const container = geoIcon.closest("div");
          if (container) {
            const pEndereco = container.querySelector("p.mb-0");
            if (pEndereco) endereco = pEndereco.innerText.trim();
          }
        }

        if (nomeEmpresa) {
          resultado.push({ rowIndex, nomeEmpresa, cnpj, site, telefone, email, endereco });
        }
      } catch (e) {
        console.log("Erro na linha " + index + ": " + e.message);
      }
    });

    return resultado;
  });

  console.log("Total de empresas encontradas: " + empresas.length);
  empresas.forEach((emp, i) => {
    console.log("  [" + (i + 1) + "] " + emp.nomeEmpresa + " | CNPJ: " + emp.cnpj +
      " | Site: " + (emp.site || "N/A") + " | Endereço: " + (emp.endereco || "N/A"));
  });

  return empresas;
}

// ==========================================
// VERIFICAÇÃO DE SITE INSTITUCIONAL
// ==========================================

const LISTAS_CLASSIFICACAO = {
  institucional: [
    "quem somos", "quem somos nos", "sobre nos", "nossa historia",
    "nossa historia da empresa", "historia da empresa", "nossa trajetoria",
    "institucional", "sobre a empresa", "conheca a empresa", "a empresa",
    "about us", "our story", "who we are", "company history",
  ],
  lojaForte: [
    "adicionar ao carrinho", "carrinho de compras", "finalizar compra",
    "adicionar no carrinho", "compre agora", "comprar agora", "comprar online",
    "frete gratis", "loja virtual", "loja online", "e-commerce",
    "ecommerce", "checkout", "add to cart", "shopping cart", "meu carrinho",
    "seu carrinho", "carrinho vazio", "sacola de compras",
  ],
  lojaFraca: [
    "carrinho", "comprar", "produto", "produtos", "preco",
    "oferta", "ofertas", "promocao", "categoria", "departamento",
    "shop", "cart", "buy", "price", "product", "sale", "brands", "marcas",
  ],
};

async function abrirComFallbackHttps(page, url) {
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    return true;
  } catch (e) {
    console.log("  [WARN] Falha ao abrir: " + e.message);

    if (url.startsWith("http://")) {
      const urlHttps = "https://" + url.slice("http://".length);
      console.log("  [INFO] Tentando HTTPS: " + urlHttps);

      try {
        await page.goto(urlHttps, { waitUntil: "domcontentloaded", timeout: 30000 });
        return true;
      } catch (e2) {
        console.log("  [WARN] HTTPS também falhou: " + e2.message);
      }
    }

    return false;
  }
}

async function verificarSiteInstitucional(context, url, nomeEmpresa) {
  console.log("\n--- Verificando site de: " + nomeEmpresa + " ---");
  console.log("URL: " + url);

  let novaAba = null;
  try {
    // context.newPage() mantém o contexto padrão (cookies/perfil real).
    // browser.newPage() criaria um contexto incógnito novo a cada empresa.
    novaAba = await context.newPage();
    novaAba.setDefaultTimeout(30000);
    novaAba.setDefaultNavigationTimeout(30000);
  } catch (e) {
    return { ehInstitucional: false, erro: "Não foi possível abrir aba: " + e.message };
  }

  const abriu = await abrirComFallbackHttps(novaAba, url);
  if (!abriu) {
    if (novaAba) await novaAba.close().catch(() => {});
    return { ehInstitucional: false, erro: "Navegação falhou" };
  }

  await aguardar(novaAba, 3000);

  try {
    const resultado = await novaAba.evaluate((listas) => {
      const normalizar = (t) =>
        (t || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase();

      const bodyText = normalizar(document.body ? document.body.innerText : "");
      const title = normalizar(document.title);
      const urlAtual = normalizar(window.location.href);

      const textoCompleto = [bodyText, title, urlAtual].join(" ");

      const encontradasFortes = listas.institucional.filter(p => textoCompleto.includes(p));
      const encontradasLojaFortes = listas.lojaForte.filter(p => textoCompleto.includes(p));
      const encontradasLojaFracas = listas.lojaFraca.filter(p => textoCompleto.includes(p));

      return {
        acessivel: document.readyState === "complete" || document.readyState === "interactive",
        temInstitucionalForte: encontradasFortes.length > 0,
        temLojaForte: encontradasLojaFortes.length > 0,
        temLojaFraca: encontradasLojaFracas.length >= 3,
        encontradasFortes,
        encontradasLojaFortes,
        encontradasLojaFracas,
        title: document.title,
        urlFinal: window.location.href,
      };
    }, LISTAS_CLASSIFICACAO);

    console.log("  Título da página: " + resultado.title);
    console.log("  URL final: " + resultado.urlFinal);
    console.log("  Acessível: " + (resultado.acessivel ? "Sim" : "Não"));
    console.log("  Institucional FORTE: " + (resultado.temInstitucionalForte ? "SIM [" + resultado.encontradasFortes.join(", ") + "]" : "NÃO"));
    console.log("  Sinais loja FORTES: " + (resultado.temLojaForte ? "SIM [" + resultado.encontradasLojaFortes.join(", ") + "]" : "NÃO"));
    console.log("  Sinais loja fracos: " + resultado.encontradasLojaFracas.length + " [" + resultado.encontradasLojaFracas.join(", ") + "]");

    const ehInstitucional = resultado.temInstitucionalForte
      && !resultado.temLojaForte
      && !resultado.temLojaFraca
      && resultado.acessivel;

    console.log("  >>> É site institucional? " + (ehInstitucional ? "SIM ✓" : "NÃO ✗"));

    await novaAba.close().catch(() => {});
    return { ehInstitucional, detalhes: resultado };

  } catch (error) {
    console.log("  ERRO ao acessar site: " + error.message);
    if (novaAba) await novaAba.close().catch(() => {});
    return { ehInstitucional: false, erro: error.message };
  }
}

// ==========================================
// FECHAR MODAL DE CRIAÇÃO
// ==========================================

async function modalCriacaoAberto(page) {
  const inputs = page.locator('input[placeholder="Jasper\'s Market"]');
  const total = await inputs.count();

  for (let i = 0; i < total; i++) {
    if (await inputs.nth(i).isVisible().catch(() => false)) return true;
  }

  return false;
}

async function clicarFecharPorEstrategia(page, seletor, timeout = 4000) {
  const candidatos = page.locator(seletor);
  const limite = Date.now() + timeout;

  while (Date.now() < limite) {
    const quantidade = await candidatos.count();
    const visiveis = [];

    for (let i = 0; i < quantidade; i++) {
      const candidato = candidatos.nth(i);
      if (await candidato.isVisible().catch(() => false)) visiveis.push(candidato);
    }

    if (visiveis.length > 0) {
      // Último visível = elemento mais recente no topo da pilha de modais
      await clicarComHover(page, visiveis[visiveis.length - 1]);
      return true;
    }

    await aguardar(page, 300);
  }

  return false;
}

async function fecharModalCriacao(page) {
  console.log("\n[ETAPA 6] Procurando botão 'Fechar' (X)...");

  const estrategias = [
    {
      nome: "SVG (path M14.017)",
      seletor: 'div[role="button"]:has(svg path[d^="M14.017"])',
    },
    {
      nome: "div de texto exato (data-sscoverage-ignore)",
      seletor:
        'div[role="button"]:has(div[data-sscoverage-ignore="true"]:text-is("Fechar"))',
    },
    {
      nome: "role=button com SVG + texto Fechar",
      seletor: 'div[role="button"]:has(svg):has-text("Fechar")',
    },
    {
      nome: "aria-label Fechar/Close",
      seletor:
        'div[role="button"][aria-label="Fechar"], div[role="button"][aria-label="Close"]',
    },
    {
      nome: "role=button com SVG + texto Close",
      seletor: 'div[role="button"]:has(svg):has-text("Close")',
    },
  ];

  for (const estrategia of estrategias) {
    if (!(await modalCriacaoAberto(page))) {
      console.log("[INFO] Modal já está fechado.");
      return true;
    }

    console.log("[INFO] Tentando fechar via: " + estrategia.nome);

    const clicou = await clicarFecharPorEstrategia(page, estrategia.seletor);

    if (!clicou) {
      console.log("[WARN] Nenhum elemento visível para: " + estrategia.nome);
      continue;
    }

    let fechou = false;

    for (let t = 0; t < 20; t++) {
      await aguardar(page, 250);
      if (!(await modalCriacaoAberto(page))) {
        fechou = true;
        break;
      }
    }

    if (fechou) {
      console.log("[SUCESSO] Modal fechado via: " + estrategia.nome);
      await aguardar(page, 1000);
      return true;
    }

    console.log("[WARN] Clique não fechou o modal, tentando próxima estratégia...");
  }

  // Fallback: marca o alvo via JS (sanitizando caracteres invisíveis) e clica
  console.log("[INFO] Tentando fallback via JS...");

  const marcado = await page.evaluate(() => {
    const limpar = (t) => (t || "").replace(/[\u200B-\u200D\uFEFF]/g, "").trim();

    const candidatos = Array.from(document.querySelectorAll('div[role="button"]'));

    const alvo = candidatos.filter((b) => {
      const texto = limpar(b.innerText);
      const temSvg = !!b.querySelector("svg");
      const rect = b.getBoundingClientRect();
      const visivel = rect.width > 0 && rect.height > 0;
      return visivel && temSvg && (texto === "Fechar" || texto === "Close");
    });

    if (!alvo.length) return false;

    alvo[alvo.length - 1].setAttribute("data-fechar-alvo", "1");
    return true;
  });

  if (marcado) {
    const alvo = page.locator('[data-fechar-alvo="1"]').first();
    await alvo.click({ force: true }).catch(() => {});
    await page
      .evaluate(() =>
        document.querySelector('[data-fechar-alvo="1"]')?.removeAttribute("data-fechar-alvo")
      )
      .catch(() => {});

    for (let t = 0; t < 20; t++) {
      await aguardar(page, 250);
      if (!(await modalCriacaoAberto(page))) {
        console.log("[SUCESSO] Modal fechado via JS.");
        await aguardar(page, 1000);
        return true;
      }
    }
  }

  // Último recurso
  console.log("[WARN] Tentando fechar com ESC...");
  await page.keyboard.press("Escape").catch(() => {});
  await aguardar(page, 1500);

  if (!(await modalCriacaoAberto(page))) {
    console.log("[SUCESSO] Modal fechado com ESC.");
    return true;
  }

  console.log("[WARN] Não foi possível confirmar o fechamento do modal, seguindo mesmo assim.");
  return false;
}

// ==========================================
// PÁGINA INICIAL
// ==========================================

async function irParaPaginaInicial(page) {
  console.log("\n[ETAPA 0] Abrindo Página inicial...");

  let alvo = null;

  const porLabel = page.locator('a[aria-label="Página inicial"][role="link"]').first();

  if (await porLabel.count().catch(() => 0)) {
    if (await porLabel.isVisible().catch(() => false)) {
      alvo = porLabel;
      console.log("[INFO] Link localizado por aria-label.");
    }
  }

  if (!alvo) {
    const porTexto = page.getByRole("link", { name: "Página inicial", exact: true }).first();

    const apareceu = await porTexto
      .waitFor({ state: "visible", timeout: 15000 })
      .then(() => true)
      .catch(() => false);

    if (apareceu) {
      alvo = porTexto;
      console.log("[INFO] Link localizado pelo texto.");
    }
  }

  if (!alvo) {
    console.log("[WARN] Link Página inicial não encontrado. Seguindo o fluxo.");
    return false;
  }

  await alvo.scrollIntoViewIfNeeded().catch(() => {});
  await aguardar(page, 800);

  await alvo.click({ force: true, timeout: 15000 }).catch(async () => {
    const caixa = await alvo.boundingBox().catch(() => null);
    if (caixa) {
      await page.mouse.click(caixa.x + caixa.width / 2, caixa.y + caixa.height / 2).catch(() => {});
    }
  });

  console.log("[SUCESSO] Página inicial clicada!");

  await aguardar(page, 4000);
  console.log("[INFO] URL atual:", page.url());

  return true;
}

// ==========================================
// TROCAR DE CONTA (OPCIONAL)
// ==========================================

/**
 * Tenta localizar o botão "Trocar de conta" dentro da janela informada.
 * Retorna um Locator visível ou null — nunca lança.
 */
async function localizarBotaoTrocarConta(page, timeout = 5000) {
  const seletores = [
    '[aria-label="Trocar de conta"][role="button"]',
    'div[role="button"][aria-label="Trocar de conta"]',
    'div[role="button"][aria-label*="Trocar de conta" i]',
    'div[role="button"]:has-text("Trocar de conta")',
  ];

  const limite = Date.now() + timeout;

  while (Date.now() < limite) {
    for (const seletor of seletores) {
      const candidatos = page.locator(seletor);
      const quantidade = await candidatos.count().catch(() => 0);

      for (let i = quantidade - 1; i >= 0; i--) {
        const candidato = candidatos.nth(i);
        if (await candidato.isVisible().catch(() => false)) {
          console.log("[INFO] Trocar de conta localizado por: " + seletor);
          return candidato;
        }
      }
    }

    await aguardar(page, 300);
  }

  return null;
}

// ==========================================
// MENU DE TROCA DE CONTA (ETAPA 2)
// ==========================================

/**
 * Executa a ETAPA 2 (achar e clicar no elemento do menu).
 * Não lança: retorna true/false.
 */
async function abrirMenuTrocaConta(page) {
  console.log("\n[ETAPA 2] Procurando elemento do menu...");

  const seletorDestino =
    "div.x6s0dn4.x78zum5.x13fuv20.x18b5jzi.x1q0q8m5.x1t7ytsu.x178xt8z.x1lun4ml.xso031l.xpilrb4.xwebqov.x1x9jw1y.xrsgblv.xceihxd.xjwep3j.x1t39747.x1wcsgtt.x1pczhz8.x1gzqxud.xbsr9hj.xm7lytj.x1ykpatu.x1iwz3mf.x1kukv79";

  let destino = null;

  for (let tentativa = 1; tentativa <= 20; tentativa++) {
    const elementos = page.locator(seletorDestino);
    const quantidade = await elementos.count();
    console.log("[INFO] Tentativa " + tentativa + " - elementos encontrados: " + quantidade);

    if (quantidade > 0) {
      for (let i = quantidade - 1; i >= 0; i--) {
        const candidato = elementos.nth(i);
        if (await candidato.isVisible().catch(() => false)) {
          destino = candidato;
          break;
        }
      }
    }

    if (destino) break;

    await aguardar(page, 1000);
  }

  if (!destino) {
    console.log("[WARN] Elemento do menu não apareceu após 20 tentativas.");
    return false;
  }

  await aguardar(page, 500);

  const boxDestino = await destino.boundingBox().catch(() => null);

  if (!boxDestino) {
    console.log("[WARN] Elemento do menu encontrado, mas sem posição visível.");
    return false;
  }

  await page.mouse.move(boxDestino.x + boxDestino.width / 2, boxDestino.y + boxDestino.height / 2);
  await aguardar(page, 300);
  console.log("[INFO] Executando clique no elemento...");
  await page.mouse.click(boxDestino.x + boxDestino.width / 2, boxDestino.y + boxDestino.height / 2);
  console.log("[INFO] Clique executado!");
  await aguardar(page, 3000);

  return true;
}

// ==========================================
// CRIAÇÃO DO PORTFÓLIO (ETAPAS 1 A 6)
// ==========================================

/**
 * Localiza o alvo "Criação manual de portfólio empresarial" pelo NOME:
 * texto exato, role=radio e aria-label. Retorna Locator visível ou null.
 */
async function localizarCriacaoManual(page, timeout = 5000) {
  const regex = new RegExp(NOME_CRIACAO_MANUAL, "i");
  const limite = Date.now() + timeout;

  while (Date.now() < limite) {
    const tentativas = [
      () => page.getByText(NOME_CRIACAO_MANUAL, { exact: true }),
      () => page.getByText(regex),
      () => page.getByRole("radio", { name: regex }),
      () => page.getByLabel(regex),
      () => page.locator('[role="radio"], [role="button"], label').filter({ hasText: regex }),
    ];

    for (const tentativa of tentativas) {
      const locator = tentativa();
      const quantidade = await locator.count().catch(() => 0);

      for (let i = quantidade - 1; i >= 0; i--) {
        const candidato = locator.nth(i);
        if (await candidato.isVisible().catch(() => false)) {
          console.log("[INFO] Alvo localizado pelo nome (posição " + (i + 1) + "/" + quantidade + ").");
          return candidato;
        }
      }
    }

    await aguardar(page, 300);
  }

  return null;
}

/**
 * Clica no alvo e confirma que o radio ficou marcado.
 * Testa ancestral clicável, label, o próprio nó e o radio interno.
 */
async function marcarCriacaoManual(page, alvo) {
  const handle = await alvo.elementHandle().catch(() => null);

  const conferirMarcado = async () => {
    if (!handle) return false;

    return page.waitForFunction((node) => {
      if (!node || !node.isConnected) return false;

      const escopos = [node];
      let pai = node.parentElement;

      for (let i = 0; i < 6 && pai; i++) {
        escopos.push(pai);
        const role = pai.getAttribute ? pai.getAttribute("role") : null;
        if (role === "button" || role === "radio" || pai.tagName === "LABEL") break;
        pai = pai.parentElement;
      }

      for (const escopo of escopos) {
        if (!escopo) continue;
        if (escopo.checked === true) return true;
        if (escopo.getAttribute && escopo.getAttribute("aria-checked") === "true") return true;
        const radio = escopo.querySelector && escopo.querySelector('input[type="radio"]');
        if (radio && radio.checked === true) return true;
      }

      const global = document.querySelector(
        'input[aria-label="' + "Criação manual de portfólio empresarial" + '"]'
      );

      return !!(global && global.checked === true);
    }, handle, { timeout: 4000 }).then(() => true).catch(() => false);
  };

  await alvo.scrollIntoViewIfNeeded().catch(() => {});
  await aguardar(page, 300);

  const estrategias = [
    {
      nome: "ancestral role=button/radio",
      acao: () => alvo.locator('xpath=ancestor::*[@role="button" or @role="radio"][1]').first()
        .click({ force: true, timeout: 5000 }),
    },
    {
      nome: "ancestral label",
      acao: () => alvo.locator('xpath=ancestor::label[1]').first()
        .click({ force: true, timeout: 5000 }),
    },
    {
      nome: "radio interno (check)",
      acao: () => alvo.locator('xpath=ancestor-or-self::*//input[@type="radio"][1]').first()
        .check({ force: true, timeout: 5000 }),
    },
    {
      nome: "clique no próprio alvo",
      acao: () => alvo.click({ force: true, timeout: 5000 }),
    },
    {
      nome: "clique via JS",
      acao: () => alvo.evaluate((el) => el.click()),
    },
  ];

  for (const estrategia of estrategias) {
    try {
      await estrategia.acao();
    } catch (e) {
      console.log("  [WARN] Estratégia '" + estrategia.nome + "' falhou: " + e.message);
    }

    if (await conferirMarcado()) {
      console.log("[SUCESSO] Criação manual marcada via: " + estrategia.nome);
      return true;
    }

    console.log("  [WARN] Não marcou via '" + estrategia.nome + "'. Tentando próxima...");
  }

  return false;
}

async function abrirCriacaoPortfolio(page) {
  // 1) Botão Criar portfólio
  console.log("\n[ETAPA 3] Procurando botão Criar portfólio...");

  const btnCriarPortfolio = await aguardarElemento(page, SELETOR_BOTAO_CRIAR_PORTFOLIO, 5000);

  if (btnCriarPortfolio) {
    await btnCriarPortfolio.click();
    console.log("[INFO] Botão Criar portfólio clicado!");
    await aguardar(page, 3000);
  } else {
    console.log("[WARN] Botão Criar portfólio não apareceu em 5s. Seguindo para o formulário.");
  }

  // 2) Radio Criação manual (5s). Se não achar, segue direto para o preenchimento.
  console.log(
    "\n[ETAPA 3.1] Procurando '" + NOME_CRIACAO_MANUAL + "'... " +
    "(se não aparecer em " + (CONFIG.tempoCriacaoManual / 1000) + "s, segue para o formulário)"
  );

  const alvoManual = await localizarCriacaoManual(page, CONFIG.tempoCriacaoManual);

  if (!alvoManual) {
    console.log("[WARN] '" + NOME_CRIACAO_MANUAL + "' não apareceu. Seguindo para o preenchimento do formulário.");
    return false;
  }

  const marcou = await marcarCriacaoManual(page, alvoManual);

  if (marcou) {
    await aguardar(page, 2000);
    return true;
  }

  console.log("[WARN] Não foi possível marcar a criação manual. Seguindo para o preenchimento do formulário.");
  return false;
}

async function criarPortfolioFacebook(context, empresa) {
  console.log("Empresa selecionada: " + empresa.nomeEmpresa);
  console.log("CNPJ: " + empresa.cnpj);
  console.log("Site: " + empresa.site);
  console.log("Telefone: " + empresa.telefone);
  console.log("Email: " + empresa.email);

  const fbPage = await context.newPage();
  fbPage.setDefaultTimeout(60000);
  fbPage.setDefaultNavigationTimeout(60000);

  await ativarAba(fbPage);

  console.log("\n[INFO] Acessando Facebook Business Settings...");
  await fbPage.goto(CONFIG.urlBusinessSettings, { waitUntil: "domcontentloaded", timeout: 60000 });
  await ativarAba(fbPage);
  await aguardar(fbPage, 5000);
  await aguardar(fbPage, 10000);

  // ETAPA 0 - ir para a página inicial
  await irParaPaginaInicial(fbPage);

  // ETAPA 1 - trocar de conta (opcional: se não aparecer em 5s, pula direto para o menu)
  console.log("\n[ETAPA 1] Localizando Trocar de conta...");

  const btnTrocar = await localizarBotaoTrocarConta(fbPage, CONFIG.tempoTrocarConta);

  if (!btnTrocar) {
    console.log(
      "[WARN] Trocar de conta não apareceu em " +
      (CONFIG.tempoTrocarConta / 1000) +
      "s. Pulando direto para a etapa do menu."
    );
  } else {
    try {
      const boxTrocar = await btnTrocar.boundingBox();
      if (!boxTrocar) throw new Error("Botão Trocar de conta sem posição");

      console.log("[INFO] Movendo mouse para Trocar de conta...");
      await fbPage.mouse.move(boxTrocar.x + boxTrocar.width / 2, boxTrocar.y + boxTrocar.height / 2);
      console.log("[INFO] Mantendo mouse por 2 segundos...");
      await aguardar(fbPage, 2000);
      console.log("[INFO] Clicando em Trocar de conta...");
      await fbPage.mouse.click(boxTrocar.x + boxTrocar.width / 2, boxTrocar.y + boxTrocar.height / 2);
      await aguardar(fbPage, 2000);
    } catch (e) {
      console.log("[WARN] Falha na ETAPA 1 (" + e.message + "). Seguindo para a etapa do menu.");
    }
  }

  // ETAPA 2 - menu (sempre executada, com ou sem clique em Trocar de conta)
  try {
    await abrirMenuTrocaConta(fbPage);
  } catch (e) {
    console.log("[WARN] Falha na ETAPA 2 (" + e.message + "). Seguindo para a criação do portfólio.");
  }

  // ETAPA 3 - criar portfólio + criação manual (opcional)
  await abrirCriacaoPortfolio(fbPage);

  // ETAPA 4 - formulário de criação
  console.log("\n[ETAPA 4] Preenchendo formulário...");
  await aguardar(fbPage, 3000);

  const inputNome = fbPage.locator('input[placeholder="Jasper\'s Market"]:visible').first();
  const nomeLimpo = limparNomeEmpresa(empresa.nomeEmpresa);

  if (await inputNome.count() === 0) {
    console.log("[WARN] Input com placeholder não encontrado, tentando fallback...");
    const todosInputs = await fbPage.locator('input[type="text"]:visible').all();
    if (todosInputs.length < 4) throw new Error("Não encontrou inputs suficientes (precisa de 4)");

    await todosInputs[0].fill(nomeLimpo);
    await todosInputs[1].fill(gerarAleatorio(8));
    await todosInputs[2].fill(gerarAleatorio(8));
    await todosInputs[3].fill(gerarAleatorio(8) + "@gmail.com");
    console.log("[INFO] Formulário preenchido via fallback global.");
  } else {
    await inputNome.fill(nomeLimpo);
    console.log("[INFO] 1. Nome preenchido: " + nomeLimpo);
    await aguardar(fbPage, 500);

    const containerPai = inputNome.locator(
      'xpath=ancestor::div[contains(@class, "x6s0dn4") and contains(@class, "x78zum5") and contains(@class, "x13fuv20")][1]'
    );
    const inputsContainer = containerPai.locator('input[type="text"]:visible');
    const totalNoContainer = await inputsContainer.count();

    if (totalNoContainer >= 4) {
      await inputsContainer.nth(1).fill(gerarAleatorio(8));
      await aguardar(fbPage, 500);
      await inputsContainer.nth(2).fill(gerarAleatorio(8));
      await aguardar(fbPage, 500);
      await inputsContainer.nth(3).fill(gerarAleatorio(8) + "@gmail.com");
      console.log("[INFO] Campos auxiliares preenchidos.");
    } else {
      console.log("[WARN] Poucos inputs no container, fallback global...");
      const inputsArray = await fbPage.locator('input[type="text"]:visible').all();
      let idxNome = -1;
      for (let i = 0; i < inputsArray.length; i++) {
        const ph = await inputsArray[i].getAttribute("placeholder").catch(() => "");
        if (ph.includes("Jasper")) { idxNome = i; break; }
      }
      if (idxNome < 0 || idxNome + 3 >= inputsArray.length) {
        throw new Error("Não conseguiu achar os 3 inputs seguintes ao nome");
      }
      await inputsArray[idxNome + 1].fill(gerarAleatorio(8));
      await inputsArray[idxNome + 2].fill(gerarAleatorio(8));
      await inputsArray[idxNome + 3].fill(gerarAleatorio(8) + "@gmail.com");
      console.log("[INFO] Campos auxiliares preenchidos via fallback por índice.");
    }
  }

  await aguardar(fbPage, 2000);

  // ETAPA 5 - criar e capturar ID
  console.log("\n[ETAPA 5] Aguardando botão Criar...");
  let btnCriar = await aguardarElemento(
    fbPage,
    'div[role="button"][data-surface*="business_portfolio_creation_modal_create_button"]',
    30000
  );

  if (!btnCriar) {
    console.log("[WARN] Seletor principal não encontrou. Tentando pelo texto...");
    const botoes = fbPage.locator('div[role="button"]:visible');
    const quantidade = await botoes.count();
    for (let i = 0; i < quantidade; i++) {
      const candidato = botoes.nth(i);
      const texto = await candidato.innerText().catch(() => "");
      if (texto.trim() === "Criar" || texto.trim() === "Create") {
        btnCriar = candidato;
        break;
      }
    }
  }

  if (!btnCriar) throw new Error("Botão Criar não encontrado.");

  const respostaCriacaoPromise = fbPage.waitForResponse(
    (response) => {
      const request = response.request();
      return response.url().includes("/api/graphql/")
        && request.method() === "POST"
        && request.headers()["x-fb-friendly-name"] === "useBusinessCreationMutationMutation";
    },
    { timeout: 60000 }
  );
  respostaCriacaoPromise.catch(() => {});

  console.log("[INFO] Clicando no botão Criar...");
  await btnCriar.click();
  console.log("[INFO] Botão Criar acionado!");

  // ==========================================
  // CHECAGEM IMEDIATA DE LIMITE DE NEGÓCIOS
  // ==========================================

  let idPortfolioCriado = null;

  respostaCriacaoPromise
    .then(async (resposta) => {
      try {
        const dados = await resposta.json();
        idPortfolioCriado = dados?.data?.bizkit_create_business?.id || null;
      } catch (e) {
        // ignora
      }
    })
    .catch(() => {});

  const janelaLimite = Date.now() + TEMPO_DETECCAO_LIMITE;

  while (Date.now() < janelaLimite) {
    if (await limiteNegociosVisivel(fbPage)) {
      console.log("\n[LIMITE] Texto detectado: \"Limite atingido para o número de negócios\"");
      console.log("[LIMITE] Você atingiu o limite do número de negócios que pode criar no momento.");
      return { fbPage, idPortfolioCriado: null, limiteAtingido: true };
    }

    if (idPortfolioCriado) break;

    await aguardar(fbPage, 500);
  }

  if (!idPortfolioCriado) {
    if (await limiteNegociosVisivel(fbPage)) {
      console.log("\n[LIMITE] Texto detectado: \"Limite atingido para o número de negócios\"");
      return { fbPage, idPortfolioCriado: null, limiteAtingido: true };
    }

    throw new Error("ID do portfólio não encontrado na resposta GraphQL.");
  }

  console.log("[SUCESSO] ID DO PORTFÓLIO CRIADO: " + idPortfolioCriado);
  await aguardar(fbPage, 5000);

  // ETAPA 6 - fechar modal
  await fecharModalCriacao(fbPage);

  return { fbPage, idPortfolioCriado, limiteAtingido: false };
}

// ==========================================
// INFORMAÇÕES DA EMPRESA (URL DIRETA)
// ==========================================

function urlInformacoesEmpresa(idPortfolioCriado) {
  return (
    "https://business.facebook.com/latest/settings/business_info/" +
    "?global_scope_id=" + idPortfolioCriado +
    "&business_id=" + idPortfolioCriado
  );
}

async function abrirInformacoesEmpresa(page, idPortfolioCriado) {
  console.log("\n[ETAPA 8] Abrindo Informações da empresa por URL direta...");

  if (page.url().includes("business_info")) {
    console.log("[INFO] Já está na página de Informações da empresa.");
    return true;
  }

  const urlInfo = urlInformacoesEmpresa(idPortfolioCriado);

  for (let tentativa = 1; tentativa <= 3; tentativa++) {
    console.log("[INFO] Tentativa " + tentativa + " - navegando para: " + urlInfo);

    try {
      await page.goto(urlInfo, { waitUntil: "domcontentloaded", timeout: 60000 });
    } catch (e) {
      console.log("[WARN] Erro de navegação: " + e.message);
    }

    await aguardar(page, 5000);

    if (page.url().includes("business_info")) {
      console.log("[SUCESSO] Página de Informações da empresa aberta.");
      return true;
    }

    console.log("[WARN] URL não confirmada: " + page.url());
  }

  return page.url().includes("business_info");
}

// ==========================================
// ABRIR INFORMAÇÕES DA EMPRESA + EDITAR
// ==========================================

async function abrirEdicaoInformacoesEmpresa(fbPage, idPortfolioCriado) {
  console.log("\n[ETAPA 7] Validando ID do portfólio criado...");

  const urlAtual = new URL(fbPage.url());
  const globalScopeId = urlAtual.searchParams.get("global_scope_id");
  const businessId = urlAtual.searchParams.get("business_id");

  console.log("[INFO] ID criado: " + idPortfolioCriado);
  console.log("[INFO] global_scope_id atual: " + globalScopeId);
  console.log("[INFO] business_id atual: " + businessId);

  if (globalScopeId !== idPortfolioCriado || businessId !== idPortfolioCriado) {
    console.log("[AVISO] ID da URL diferente do ID criado. Redirecionando...");
    const urlPortfolio =
      "https://business.facebook.com/latest/settings/business_users/" +
      "?global_scope_id=" + idPortfolioCriado +
      "&business_id=" + idPortfolioCriado;
    await fbPage.goto(urlPortfolio, { waitUntil: "domcontentloaded", timeout: 60000 });
    await aguardar(fbPage, 5000);
  } else {
    console.log("[SUCESSO] Os IDs da URL correspondem ao portfólio criado!");
  }

  const abriu = await abrirInformacoesEmpresa(fbPage, idPortfolioCriado);

  if (!abriu) {
    throw new Error("Não foi possível abrir Informações da empresa para o ID " + idPortfolioCriado);
  }

  await aguardar(fbPage, 3000);

  // Se o formulário já estiver aberto, não clica em Editar de novo
  const inputNomeVisivel = fbPage.locator('input[placeholder*="nome comercial" i]').first();
  if (await inputNomeVisivel.count() > 0 && await inputNomeVisivel.isVisible().catch(() => false)) {
    console.log("[INFO] Formulário já está aberto, seguindo sem clicar em Editar.");
    return;
  }

  console.log("\n[ETAPA 9] Aguardando botão Editar...");

  const seletoresEditar = [
    `div[role="button"][data-surface*="business-info-edit-business-details"]`,
    `div[role="button"]:text-is("Editar")`,
    `div[role="button"]:has-text("Editar")`,
    `div[role="button"]:text-is("Edit")`,
    `div[role="button"]:text-is("Editar")`,
  ];

  let btnEditar = null;

  for (let t = 0; t < 40 && !btnEditar; t++) {
    for (const seletor of seletoresEditar) {
      const candidatos = fbPage.locator(seletor);
      const quantidade = await candidatos.count();

      const visiveis = [];
      for (let i = 0; i < quantidade; i++) {
        const candidato = candidatos.nth(i);
        if (await candidato.isVisible().catch(() => false)) visiveis.push(candidato);
      }

      if (visiveis.length === 0) continue;

      let alvo = null;
      let menorTexto = Infinity;

      for (const candidato of visiveis) {
        const tamanho = (await candidato.innerText().catch(() => "")).length;
        if (tamanho < menorTexto) {
          menorTexto = tamanho;
          alvo = candidato;
        }
      }

      if (alvo) {
        btnEditar = alvo;
        console.log("[INFO] Botão Editar localizado por: " + seletor);
        break;
      }
    }

    if (!btnEditar) {
      const marcado = await fbPage.evaluate(() => {
        const limpar = (t) =>
          (t || "").replace(/[\u200B-\u200D\uFEFF]/g, "").replace(/\s+/g, " ").trim().toLowerCase();

        const candidatos = Array.from(document.querySelectorAll('div[role="button"], [role="button"]'));

        const achados = candidatos.filter((el) => {
          const texto = limpar(el.innerText);
          if (texto !== "editar" && texto !== "edit") return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });

        if (!achados.length) return false;

        achados[0].setAttribute("data-alvo-editar", "1");
        return true;
      });

      if (marcado) {
        btnEditar = fbPage.locator('[data-alvo-editar="1"]').first();
        console.log("[INFO] Botão Editar localizado via JS.");
        await fbPage
          .evaluate(() => document.querySelector('[data-alvo-editar="1"]')?.removeAttribute("data-alvo-editar"))
          .catch(() => {});
      }
    }

    if (!btnEditar) await aguardar(fbPage, 1000);
  }

  if (!btnEditar) throw new Error("Botão Editar não encontrado nas Informações da empresa.");

  await clicarComHover(fbPage, btnEditar);
  console.log("[INFO] Botão Editar clicado!");
  await aguardar(fbPage, 3000);
}

// ==========================================
// NOME COMERCIAL + PAÍS
// ==========================================

async function preencherIdentificacao(page, empresa) {
  console.log("\n[ETAPA 10] Preenchendo nome comercial...");

  const inputNome = page.locator(
    'input[placeholder*="nome comercial" i], input[placeholder*="Insira o nome" i]'
  ).first();

  await inputNome.waitFor({ state: "visible", timeout: CONFIG.timeout });

  const nomeLimpo = limparNomeEmpresa(empresa.nomeEmpresa);
  await inputNome.fill(nomeLimpo);
  console.log("[INFO] Nome comercial preenchido: " + nomeLimpo);
  await aguardar(page, 800);

  console.log("\n[ETAPA 11] Selecionando Brasil...");

  const dropdownPais = page.locator('div[role="combobox"][aria-invalid="true"]').last();
  await dropdownPais.waitFor({ state: "visible", timeout: CONFIG.timeout });

  const campoPaisHandle = await dropdownPais.elementHandle();
  await dropdownPais.click();
  await aguardar(page, 700);

  const listaId = await campoPaisHandle.getAttribute("aria-owns");
  if (!listaId) throw new Error("Lista de países não identificada.");

  const lista = page.locator("#" + listaId);
  await lista.waitFor({ state: "visible" });

  const opcaoBrasil = lista.locator('[role="option"]').filter({ hasText: /^Brasil$/ }).first();

  let encontrado = false;
  for (let i = 0; i < 100; i++) {
    if (await opcaoBrasil.count() > 0 && await opcaoBrasil.isVisible().catch(() => false)) {
      encontrado = true;
      break;
    }
    await lista.evaluate(el => { el.scrollTop += 300; });
    await aguardar(page, 150);
  }

  if (!encontrado) throw new Error("Brasil não encontrado na lista.");

  await opcaoBrasil.click();
  await aguardar(page, 1200);
  await campoPaisHandle.dispose();

  console.log("[SUCESSO] Brasil selecionado!");
}

// ==========================================
// MAPEAR CAMPOS DO FORMULÁRIO
// ==========================================

async function mapearCampos(page) {
  const inputs = page.locator('input[type="text"]:visible');
  const total = await inputs.count();
  console.log("[INFO] Inputs visíveis:", total);

  const descritores = [];
  for (let i = 0; i < total; i++) {
    const input = inputs.nth(i);
    descritores.push({
      i,
      placeholder: (await input.getAttribute("placeholder")) || "",
      ariaLabel: (await input.getAttribute("aria-label")) || "",
      id: (await input.getAttribute("id")) || "",
    });
  }

  const chaves = {
    nome: /nome comercial|insira o nome/i,
    rua: /rua|logradouro|endereço|endereco/i,
    bairro: /bairro/i,
    cidade: /cidade/i,
    estado: /estado/i,
    cep: /cep/i,
    telefone: /telefone|número comercial|numero comercial/i,
    site: /site|website|url/i,
    fiscal: /fiscal|cnpj/i,
  };

  const mapa = {};

  for (const [chave, regex] of Object.entries(chaves)) {
    const achado = descritores.find(d => regex.test(d.placeholder + " " + d.ariaLabel + " " + d.id));
    if (achado) mapa[chave] = achado.i;
  }

  if (mapa.nome === undefined) {
    mapa.nome = 0;
  }

  const sequencia = ["nome", "rua", "bairro", "cidade", "estado", "cep", "telefone", "site", "fiscal"];
  sequencia.forEach((chave, offset) => {
    if (mapa[chave] === undefined) mapa[chave] = mapa.nome + offset;
  });

  for (const [chave, indice] of Object.entries(mapa)) {
    if (indice >= total) {
      throw new Error("Campo " + chave + " não encontrado. Índice: " + indice);
    }
  }

  console.log("[INFO] Mapa de campos:", mapa);
  return mapa;
}

// ==========================================
// NÚMERO VIRTUAL
// ==========================================

async function gerarNumeroVirtual(context, ddd) {
  console.log("\n[ETAPA] GERANDO NÚMERO VIRTUAL");

  const paginaVirtual = await context.newPage();
  paginaVirtual.setDefaultTimeout(CONFIG.timeout);
  paginaVirtual.setDefaultNavigationTimeout(CONFIG.navigationTimeout);

  await ativarAba(paginaVirtual);

  console.log("[INFO] Abrindo número virtual...");
  await paginaVirtual.goto(CONFIG.numeroVirtualUrl, { waitUntil: "domcontentloaded" });
  await ativarAba(paginaVirtual);
  await aguardar(paginaVirtual, 2500);

  console.log("[ETAPA] Selecionando Facebook...");
  let opcaoFacebook = null;
  const estrategiasFacebook = [
    () => paginaVirtual
      .locator('div[data-loc="client/src/components/StoreLayout.tsx:2047"]')
      .filter({ has: paginaVirtual.locator('p[data-loc="client/src/components/StoreLayout.tsx:2091"]') })
      .first(),
    () => paginaVirtual.getByText(/^Facebook$/i).first(),
    () => paginaVirtual.locator('div, button, span, p').filter({ hasText: /^Facebook$/i }).first(),
  ];
  for (const tentar of estrategiasFacebook) {
    try {
      const cand = tentar();
      const visivel = await cand.isVisible().catch(() => false);
      if (visivel) { opcaoFacebook = cand; break; }
      const apareceu = await cand.waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);
      if (apareceu) { opcaoFacebook = cand; break; }
    } catch (e) { /* tenta próxima */ }
  }
  if (!opcaoFacebook) {
    throw new Error("Opção Facebook não encontrada na página de números virtuais.");
  }
  await opcaoFacebook.click();
  await aguardar(paginaVirtual, 1200);
  console.log("[SUCESSO] Facebook selecionado!");

  console.log("[ETAPA] Preenchendo DDD:", ddd);
  let inputDDD = null;
  const estrategiasDDD = [
    () => paginaVirtual.locator('input[data-loc="client/src/components/ServiceApiOptions.tsx:305"][placeholder="Ex: 11"]').first(),
    () => paginaVirtual.locator('input[placeholder*="Ex: 11" i]').first(),
    () => paginaVirtual.locator('input[placeholder*="DDD" i]').first(),
    () => paginaVirtual.locator('input[type="text"]').first(),
  ];
  for (const t of estrategiasDDD) {
    try {
      const c = t();
      if (await c.isVisible().catch(() => false)) { inputDDD = c; break; }
      if (await c.waitFor({ state: "visible", timeout: 3000 }).then(() => true).catch(() => false)) { inputDDD = c; break; }
    } catch (e) { /* tenta próxima */ }
  }
  if (!inputDDD) throw new Error("Input de DDD não encontrado.");
  await inputDDD.fill(ddd);
  await aguardar(paginaVirtual, 500);

  console.log("[ETAPA] Clicando em Gerar...");
  const botaoGerar = paginaVirtual
    .locator('button[data-tour="generate-button"]')
    .filter({ hasText: "Gerar" })
    .first();

  await botaoGerar.waitFor({ state: "visible" });
  await botaoGerar.click();
  console.log("[INFO] Aguardando geração...");

  const seletorLinhas = SELETOR_TBODY_NUMEROS + " tr";

  // Mesmo seletor usado no criar.js (que funcionava nesta etapa).
  const primeiroNumero = paginaVirtual
    .locator(seletorLinhas)
    .first()
    .locator('[data-tour="activation-number"] > div > span').filter({ hasText: /[0-9]{8,}/ })
    .first();

  // Fallback: texto da primeira linha, caso o data-loc interno mude.
  const primeiraLinha = paginaVirtual.locator(seletorLinhas).first();

  const inicioGeracao = Date.now();
  let numeroGerado = "";
  let avisouCaptcha = false;
  let proximoLog = 15000;

  // Espera ativa: loga progresso, avisa sobre captcha/erro e nao "congela" em silencio.
  while (Date.now() - inicioGeracao < CONFIG.timeout) {
    if (paginaVirtual.isClosed()) {
      throw new Error("A aba do número virtual foi fechada durante a geração.");
    }

    if (await primeiroNumero.isVisible().catch(() => false)) {
      numeroGerado = ((await primeiroNumero.innerText().catch(() => "")) || "").replace(/[^0-9]/g, "");
      if (numeroGerado) break;
    }

    if (await primeiraLinha.isVisible().catch(() => false)) {
      const textoLinha = ((await primeiraLinha.innerText().catch(() => "")) || "");
      const achado = textoLinha.match(/[0-9]{10,14}/);
      if (achado) {
        numeroGerado = achado[0];
        break;
      }
    }

    const tokenCaptcha = await lerTokenCaptcha(paginaVirtual);
    const captchaPendente = await paginaVirtual
      .locator('iframe[src*="hcaptcha"], iframe[src*="recaptcha"], .h-captcha, #captcha-widget')
      .first()
      .isVisible()
      .catch(() => false);

    if ((captchaPendente && !tokenCaptcha) || (await erroCaptchaVisivel(paginaVirtual))) {
      if (!avisouCaptcha) {
        console.log("[WARN] Captcha (ou erro de captcha) na página do número virtual. Resolva na janela do navegador...");
        await ativarAba(paginaVirtual);
        avisouCaptcha = true;
      }
    }

    const decorrido = Date.now() - inicioGeracao;
    if (decorrido >= proximoLog) {
      console.log("[INFO] Ainda aguardando o número aparecer... (" + Math.round(decorrido / 1000) + "s)");
      proximoLog += 15000;
    }

    await aguardar(paginaVirtual, 1000);
  }

  if (!numeroGerado) {
    await dumpEstado(paginaVirtual, "numero_virtual_nao_gerado");
    throw new Error(
      "Número virtual não apareceu em " + Math.round(CONFIG.timeout / 1000) + "s. " +
      "Verifique saldo/captcha/limite no site do número virtual (screenshot salvo acima)."
    );
  }

  const linha = paginaVirtual
    .locator(seletorLinhas)
    .filter({ hasText: numeroGerado })
    .first();

  // Copiar o numero (sem codigo do pais) pelo botao da linha.
  const botaoCopiarNumero = linha
    .locator('button[title="Copiar sem código do país"]')
    .first();

  const copiarVisivel = await botaoCopiarNumero
    .waitFor({ state: "visible", timeout: 10000 })
    .then(() => true)
    .catch(() => false);

  if (copiarVisivel) {
    await botaoCopiarNumero.click({ force: true, timeout: 15000 }).catch(() => {});
    await aguardar(paginaVirtual, 400);
    console.log("[INFO] Botao copiar numero clicado.");

    try {
      await paginaVirtual.context()
        .grantPermissions(["clipboard-read", "clipboard-write"])
        .catch(() => {});

      const copiado = ((await paginaVirtual.evaluate(
        () => navigator.clipboard.readText().catch(() => "")
      )) || "").replace(/[^0-9]/g, "");

      if (copiado.length >= 10 && copiado.length <= 11) {
        console.log("[INFO] Numero lido da area de transferencia:", copiado);
      } else if (copiado.length >= 4 && copiado.length <= 8) {
        // O botao "Copiar numero" nao deve sobrescrever o codigo SMS na area de transferencia
        await paginaVirtual.evaluate(
          (valor) => navigator.clipboard.writeText(valor).catch(() => {}),
          copiado
        ).catch(() => {});
      }
    } catch (e) {
      // ignora, segue com o numero lido da tabela
    }
  } else {
    console.log("[WARN] Botao copiar numero nao encontrado. Seguindo com o numero da tabela.");
  }

  console.log("[SUCESSO] Número gerado:", numeroGerado);
  return { numero: numeroGerado, pagina: paginaVirtual, linha };
}

// ==========================================
// SALVAR NA BM
// ==========================================

async function salvarEmpresa(page) {
  console.log("\n==========================================");
  console.log("[ETAPA 15] SALVANDO ALTERAÇÕES NA BM");
  console.log("==========================================");

  const seletorSalvar =
    'div[role="button"][data-surface="/bizweb:settings/bizweb:SETTINGS/lib:biz_kit_settings_modal_ased/lib:settings-modal-primary-button-label"]';

  const botaoSalvar = page.locator(seletorSalvar).last();
  await botaoSalvar.waitFor({ state: "visible", timeout: CONFIG.timeout });
  console.log("[INFO] Botão de salvar identificado.");

  await page.waitForFunction((sel) => {
    const botoes = Array.from(document.querySelectorAll(sel));
    const botao = botoes[botoes.length - 1];
    return botao
      && botao.getAttribute("aria-disabled") !== "true"
      && botao.getAttribute("aria-busy") !== "true";
  }, seletorSalvar, { timeout: CONFIG.timeout });

  console.log("[INFO] Botão habilitado.");
  await aguardar(page, 500);

  if (await botaoSalvar.getAttribute("aria-disabled") === "true") {
    throw new Error("O botão Salvar continua desabilitado.");
  }

  console.log("[INFO] Clicando em Salvar...");
  await botaoSalvar.click();
  console.log("[SUCESSO] Clique em Salvar realizado!");
  await aguardar(page, 3000);
}

// ==========================================
// ETAPA 16 - RECEITA FEDERAL
// ==========================================

async function preencherCNPJ(page, cnpjFormatado) {
  console.log("[INFO] Aguardando input do CNPJ...");

  const seletores = [
    'input[mask="AA.AAA.AAA/AAAA-AA"]',
    'input[name="cnpj"]',
    'input[id="cnpj"]',
    'input[name="numero"]',
    'input[id="numero"]',
    'input[placeholder*="cnpj" i]',
    'input[type="text"]',
  ];

  for (const sel of seletores) {
    const campo = page.locator(sel).first();
    const visivel = await campo.isVisible().catch(() => false);
    if (!visivel) continue;

    await campo.fill(cnpjFormatado);
    const valor = await campo.inputValue();

    if (valor !== cnpjFormatado) {
      throw new Error("O valor preenchido não corresponde ao CNPJ.");
    }

    console.log("[SUCESSO] CNPJ inserido:", valor);
    return true;
  }

  throw new Error("Campo de CNPJ não encontrado.");
}

/**
 * Uma única leitura de DOM por verificação — nada de métodos inexistentes no handle.
 */
async function infoBotao(el) {
  return el
    .evaluate((node) => {
      const icone = node.querySelector("i");
      const rect = node.getBoundingClientRect();
      return {
        tag: node.tagName ? node.tagName.toLowerCase() : "",
        cls: node.getAttribute("class") || "",
        name: (node.getAttribute("name") || "").toLowerCase(),
        texto: (node.innerText || "").replace(/\s+/g, " ").trim(),
        iconeCls: icone ? icone.getAttribute("class") || "" : "",
        conectado: node.isConnected === true,
        visivel: node.offsetParent !== null || rect.width > 0 || rect.height > 0,
        bloqueado:
          node.disabled === true ||
          node.hasAttribute("disabled") ||
          node.getAttribute("aria-disabled") === "true",
      };
    })
    .catch(() => null);
}

/**
 * Veredito único: { ok, bloqueado, motivo }.
 * Rejeita o QSA por name, ícone e texto antes de exigir fa-search + "Consultar".
 */
async function avaliarAlvo(el) {
  const info = await infoBotao(el);

  if (!info || !info.conectado) return { ok: false, motivo: "desconectado" };
  if (!info.visivel) return { ok: false, motivo: "invisivel" };
  if (info.tag !== "button") return { ok: false, motivo: "tag=" + info.tag };

  if (info.name === "qsa") return { ok: false, motivo: "name=qsa" };
  if (/\bfa-users\b/.test(info.iconeCls)) return { ok: false, motivo: "icone=users" };
  if (/\bqsa\b/i.test(info.texto)) return { ok: false, motivo: "texto contem QSA" };

  if (!/\bbtn\b/.test(info.cls) || !/\bbtn-primary\b/.test(info.cls)) {
    return { ok: false, motivo: "classe=" + info.cls };
  }
  if (!/\bfa-search\b/.test(info.iconeCls)) {
    return { ok: false, motivo: "icone=" + info.iconeCls };
  }
  if (info.texto.toLowerCase() !== "consultar") {
    return { ok: false, motivo: "texto=" + info.texto };
  }

  return { ok: true, bloqueado: info.bloqueado, motivo: "alvo" };
}

/**
 * Retorna um ElementHandle (referência fixa) já validado — nunca um índice.
 */
async function localizarBotaoConsultar(page) {
  const candidatos = page
    .locator(SELETOR_BOTAO_CONSULTAR)
    .filter({ has: page.locator("i.fas.fa-search") })
    .filter({ hasNot: page.locator("i.fas.fa-users") })
    .filter({ hasText: /^\s*Consultar\s*$/i });

  const total = await candidatos.count().catch(() => 0);

  for (let i = 0; i < total; i++) {
    const el = await candidatos.nth(i).elementHandle().catch(() => null);
    if (!el) continue;
    const r = await avaliarAlvo(el);
    if (!r.ok) {
      if (r.motivo !== "invisivel") console.log("  [SKIP] candidato descartado: " + r.motivo);
      continue;
    }
    return el;
  }

  return null;
}

async function esperarBotaoHabilitado(page, el) {
  for (let t = 0; t < MAX_TENTATIVAS_HABILITAR; t++) {
    const r = await avaliarAlvo(el);

    // Elemento sumiu, virou outro botão ou deixou de ser o alvo: o chamador relocaliza.
    if (!r.ok) {
      console.log("  [INFO] Alvo invalidado (" + r.motivo + ").");
      return false;
    }

    if (!r.bloqueado) {
      console.log("[INFO] Botão Consultar habilitado.");
      return true;
    }

    if (t % 15 === 0) {
      console.log("  Aguardando botão habilitar... (" + (t + 1) + "/" + MAX_TENTATIVAS_HABILITAR + ")");
    }
    await aguardar(page, 1000);
  }
  return false;
}

async function clicarNoBotao(page, el) {
  // Clica no handle validado; se ele morrer (re-render do Angular),
  // relocaliza pelo seletor estrito antes de tentar de novo.
  let alvo = el;
  for (let tent = 1; tent <= 3; tent++) {
    try {
      await alvo.click({ timeout: 15000 });
      return true;
    } catch (e) {
      console.log("[WARN] Falha ao clicar (tentativa " + tent + "): " + e.message);
      const novo = await localizarBotaoConsultar(page);
      if (!novo) return false;
      if (!(await esperarBotaoHabilitado(page, novo))) return false;
      alvo = novo;
    }
  }
  return false;
}

/**
 * Lê o token do captcha (hCaptcha/reCAPTCHA) presente na página.
 * Retorna string vazia quando ainda não há token válido.
 */
async function lerTokenCaptcha(page) {
  try {
    return await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      return el && el.value ? String(el.value) : "";
    }, SELETOR_TOKEN_HCAPTCHA);
  } catch (e) {
    return "";
  }
}

/**
 * Verifica se a mensagem de erro de captcha está na tela.
 */
async function erroCaptchaVisivel(page) {
  try {
    return await page.evaluate((fonte) => {
      const texto = (document.body && document.body.innerText) || "";
      const normalizado = texto
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase();
      return normalizado.includes(fonte);
    }, REGEX_ERRO_CAPTCHA);
  } catch (e) {
    return false;
  }
}

/**
 * Espera o resultado da consulta: saída do formulário (sucesso)
 * ou a mensagem de erro de captcha (recusa).
 */
async function esperarResultadoOuErro(page, timeout = 20000) {
  const inicio = Date.now();

  while (Date.now() - inicio < timeout) {
    if (await erroCaptchaVisivel(page)) {
      return { ok: false, erroCaptcha: true };
    }

    const aindaNoFormulario =
      page.url().includes("Cnpjreva_Solicitacao") ||
      !!(await localizarBotaoConsultar(page));

    if (!aindaNoFormulario) {
      return { ok: true };
    }

    await aguardar(page, 500);
  }

  return { ok: false };
}

/**
 * Espera o token do captcha aparecer, dentro da janela informada.
 * Retorna o token ou string vazia.
 */
async function esperarTokenCaptcha(page, timeout = 120000) {
  const inicio = Date.now();
  let avisou = false;

  while (Date.now() - inicio < timeout) {
    const token = await lerTokenCaptcha(page);
    if (token) return token;

    if (!avisou) {
      console.log("[INFO] Aguardando o token do captcha ser gerado...");
      avisou = true;
    }

    await aguardar(page, 500);
  }

  return "";
}

/**
 * Fluxo da consulta: espera o botão, exige token válido, clica UMA vez por token
 * e, se o servidor recusar o captcha, recarrega a página e recomeça.
 * Token de hCaptcha é de uso único e expira em ~2 min, por isso não se reaproveita.
 */
async function clicarConsultarAteSumir(page, cnpjFormatado) {
  console.log("\n=== AGUARDANDO hCAPTCHA / BOTAO CONSULTAR ===");
  console.log("Se houver hCaptcha, resolva na janela do navegador.");

  let btnInicial = null;
  for (let t = 0; t < MAX_TENTATIVAS_HABILITAR; t++) {
    btnInicial = await localizarBotaoConsultar(page);
    if (btnInicial) break;
    if (t % 15 === 0) {
      console.log("  Aguardando botão aparecer... (" + (t + 1) + "/" + MAX_TENTATIVAS_HABILITAR + ")");
    }
    await aguardar(page, 1000);
  }

  if (!btnInicial) {
    console.log("[INFO] Botão Consultar ainda não apareceu. Aguardando até 5 min para você resolver o captcha/hCaptcha no navegador...");
    const limiteBtn = Date.now() + 300000;
    while (Date.now() < limiteBtn && !(await localizarBotaoConsultar(page))) {
      await aguardar(page, 2000);
    }
    btnInicial = await localizarBotaoConsultar(page);
    if (!btnInicial) console.log("[WARN] Botão Consultar não apareceu em 5 min. Seguindo mesmo assim.");
  } else if (!(await esperarTokenCaptcha(page, 300000))) {
    console.log("[INFO] Token não gerado em 5 min. Seguindo mesmo assim.");
  }

  for (let rodada = 1; rodada <= MAX_RODADAS_CLIQUE; rodada++) {
    let btn = await localizarBotaoConsultar(page);

    // A página pode ter acabado de recarregar: dá uma janela curta para o botão voltar.
    if (!btn) {
      for (let t = 0; t < 20 && !btn; t++) {
        await aguardar(page, 500);
        btn = await localizarBotaoConsultar(page);
      }

      if (!btn) {
        console.log("[INFO] Botão Consultar não está mais na página. Seguindo o fluxo.");
        return true;
      }
    }

    // Nunca clica sem token: sem token o servidor devolve "Erro ao validar captcha".
    let token = await esperarTokenCaptcha(page, 120000);

    if (!token) {
      console.log("[WARN] Sem token de captcha nesta rodada. Aguardando até 5 min para você resolver no navegador...");
      token = await esperarTokenCaptcha(page, 300000);
      if (!token) {
        console.log("[WARN] Sem token após 5 min. Tentando novamente na próxima rodada.");
        continue;
      }
      continue;
    }

    // Relê imediatamente antes do clique — o token pode ter expirado durante a espera.
    token = await lerTokenCaptcha(page);
    if (!token) {
      console.log("[INFO] Token expirou antes do clique. Recomeçando a rodada...");
      continue;
    }

    console.log("[INFO] Clicando no botão Consultar (rodada " + rodada + ") com token válido...");
    const clicou = await clicarNoBotao(page, btn);

    if (!clicou) {
      console.log("[WARN] Não foi possível clicar no botão nesta rodada.");
      continue;
    }

    const resultado = await esperarResultadoOuErro(page, 20000);

    if (resultado.ok) {
      console.log("[SUCESSO] Consulta aceita.");
      return true;
    }

    if (resultado.erroCaptcha) {
      console.log("[WARN] Captcha recusado pelo servidor. Recarregando a página...");
      await page.reload({ waitUntil: "domcontentloaded", timeout: CONFIG.navigationTimeout }).catch(() => {});
      await ativarAba(page);
      await aguardar(page, 2500);

      try {
        await preencherCNPJ(page, cnpjFormatado);
      } catch (e) {
        console.log("[WARN] Falha ao repreenchar o CNPJ após recarga: " + e.message);
      }

      continue;
    }

    console.log("[WARN] Sem resposta conclusiva nesta rodada. Tentando novamente...");
  }

  console.log("[WARN] Limite de rodadas atingido.");
  return false;
}

async function editarTelefone(page, telefoneNovo) {
  console.log("\n=== EDITANDO TELEFONE ===");

  // Garante formato (DD) 9XXXX-XXXX, sem DDI
  const telefoneFormatado = formatarTelefone(telefoneNovo);

  console.log("[INFO] Telefone a ser gravado no comprovante:", telefoneFormatado);

  const client = await page.context().newCDPSession(page);
  await client.send("Runtime.enable");

  const expressaoEditar = [
    "(function(){",
    " var novo = " + JSON.stringify(telefoneFormatado) + ";",
    " var alterados = [];",
    " var tds = document.querySelectorAll('td.section');",
    " for (var i = 0; i < tds.length; i++) {",
    " var title = tds[i].querySelector('.section-title');",
    " var data = tds[i].querySelector('.section-data');",
    " if (!title || !data) continue;",
    " if (title.innerText.trim().toUpperCase().indexOf('TELEFONE') === -1) continue;",
    " var antes = data.innerHTML;",
    " if (data.textContent.trim() === novo) {",
    " alterados.push({ antes: antes.substring(0,120), title: title.innerText.trim(), jaEstava: true });",
    " continue;",
    " }",
    " data.textContent = novo;",
    " alterados.push({ antes: antes.substring(0,120), title: title.innerText.trim(), jaEstava: false });",
    " }",
    " return { sucesso: alterados.length > 0, alterados: alterados };",
    "})()",
  ].join("\n");

  const expressaoConferir = [
    "(function(){",
    " var novo = " + JSON.stringify(telefoneFormatado) + ";",
    " var tds = document.querySelectorAll('td.section');",
    " var total = 0;",
    " var iguais = 0;",
    " var atual = null;",
    " for (var i = 0; i < tds.length; i++) {",
    " var title = tds[i].querySelector('.section-title');",
    " var data = tds[i].querySelector('.section-data');",
    " if (!title || !data) continue;",
    " if (title.innerText.trim().toUpperCase().indexOf('TELEFONE') === -1) continue;",
    " total++;",
    " atual = data.textContent.trim();",
    " if (atual === novo) iguais++;",
    " }",
    " return { ok: total > 0 && iguais === total, total: total, iguais: iguais, atual: atual };",
    "})()",
  ].join("\n");

  for (let tentativa = 0; tentativa < 120; tentativa++) {
    const resultadoEdicao = await client.send("Runtime.evaluate", {
      expression: expressaoEditar,
      awaitPromise: true,
      returnByValue: true,
    });

    const parsed = resultadoEdicao.result.value || {};

    if (parsed.sucesso) {
      const alterados = parsed.alterados || [];
      const jaEstava = alterados.every((a) => a.jaEstava);

      if (jaEstava) {
        console.log("[INFO] Telefone já estava correto no documento.");
      } else {
        console.log("[INFO] Célula(s) de telefone editada(s): " + alterados.length);
        alterados.forEach((a, i) => {
          console.log("  [" + i + "] " + a.title + " | antes: " + a.antes);
        });
      }

      await aguardar(page, 1200);

      const resultadoConferencia = await client.send("Runtime.evaluate", {
        expression: expressaoConferir,
        awaitPromise: true,
        returnByValue: true,
      });

      const conferencia = resultadoConferencia.result.value || {};

      if (conferencia.ok) {
        console.log(
          "[SUCESSO] Telefone alterado e confirmado na Receita:",
          conferencia.atual,
          "(" + conferencia.iguais + "/" + conferencia.total + " célula(s))"
        );
        await aguardar(page, 500);
        return true;
      }

      console.log(
        "[WARN] Valor não permaneceu (" + conferencia.iguais + "/" + conferencia.total + "). Reaplicando..."
      );

      await aguardar(page, 500);
      continue;
    }

    if (tentativa % 10 === 0) {
      console.log("  Aguardando elemento aparecer... (" + (tentativa + 1) + "/120)");
    }

    await aguardar(page, 1000);
  }

  console.log("[WARN] Timeout: telefone não alterado na Receita.");
  return false;
}

async function salvarPDF(page, cnpjDigitos) {
  const client = await page.context().newCDPSession(page);
  await client.send("Page.enable");
  await page.emulateMedia({ media: "print" });

  const pdf = await client.send("Page.printToPDF", {
    printBackground: true,
    paperWidth: 8.27,
    paperHeight: 11.69,
    marginTop: 0.4,
    marginBottom: 0.4,
    marginLeft: 0.4,
    marginRight: 0.4,
  });

  const pdfPath = path.join(CONFIG.pastaPDFs, "comprovante_" + cnpjDigitos + ".pdf");
  fs.writeFileSync(pdfPath, Buffer.from(pdf.data, "base64"));
  console.log("[SUCESSO] PDF gerado:", pdfPath);
  return pdfPath;
}

async function consultarReceitaFederal(context, cnpjFormatado, telefoneNovo) {
  const cnpjDigitos = digitosCnpj(cnpjFormatado);

  console.log("\n==========================================");
  console.log("[ETAPA 16] CONSULTA NA RECEITA FEDERAL");
  console.log("==========================================");
  console.log("[INFO] CNPJ: " + cnpjFormatado);
  console.log("[INFO] Telefone a aplicar: " + formatarTelefone(telefoneNovo));

  const receitaPage = await context.newPage();
  receitaPage.setDefaultTimeout(CONFIG.timeout);
  receitaPage.setDefaultNavigationTimeout(CONFIG.navigationTimeout);

  try {
    // Aba ativa + janela normal: sem isso o hCaptcha não renderiza em segundo plano.
    await ativarAba(receitaPage);

    console.log("[INFO] Acessando Receita Federal...");
    await receitaPage.goto(CONFIG.urlReceita, {
      waitUntil: "domcontentloaded",
      timeout: CONFIG.navigationTimeout,
    });

    await ativarAba(receitaPage);
    await aguardar(receitaPage, 3000);

    await preencherCNPJ(receitaPage, cnpjFormatado);

    await clicarConsultarAteSumir(receitaPage, cnpjFormatado);

    console.log("[INFO] Aguardando carregar resultado...");
    await aguardar(receitaPage, 8000);

    await editarTelefone(receitaPage, telefoneNovo);

    const pdfPath = await salvarPDF(receitaPage, cnpjDigitos);

    console.log("[SUCESSO] PDF salvo: " + pdfPath);
    return { pdfPath, receitaPage };
  } catch (e) {
    console.log("[ERRO] Falha na consulta da Receita: " + e.message);
    return { pdfPath: null, receitaPage };
  }
}

// ==========================================
// ETAPA 17 - FLUXO WHATSAPP BUSINESS
// ==========================================

async function clicarSeAparecer(page, seletor, nome, tempoEspera = 10000) {
  console.log(`[INFO] Procurando: ${nome}`);

  try {
    const elemento = page.locator(seletor).first();

    await elemento.waitFor({
      state: "visible",
      timeout: tempoEspera,
    });

    console.log(`[INFO] ${nome} encontrado!`);

    await elemento.click({
      force: true,
      timeout: 15000,
      noWaitAfter: true,
    });

    console.log(`[SUCESSO] ${nome} clicado!`);

    await aguardar(page, 1000);

    return true;

  } catch (erro) {
    console.log(`[AVISO] ${nome} não apareceu ou não foi clicado.`);
    console.log(`[INFO] Motivo: ${erro.message}`);

    return false;
  }
}

/**
 * Verifica por até `timeout` ms se o botão "Fechar" aparece; se aparecer, clica.
 * Retorna true se clicou, false se não apareceu no tempo.
 */
async function fecharSeAparecer(page, timeout = 5000) {
  const seletores = [
    'div[role="button"]:has(div[data-sscoverage-ignore="true"]:text-is("Fechar"))',
    'div[role="button"]:has(svg path[d^="M14.017"])',
    'div[role="button"]:has(svg):has-text("Fechar")',
    'div[role="button"][aria-label="Fechar"]',
  ];

  const limite = Date.now() + timeout;

  while (Date.now() < limite) {
    for (const seletor of seletores) {
      const candidatos = page.locator(seletor);
      const quantidade = await candidatos.count().catch(() => 0);

      for (let i = quantidade - 1; i >= 0; i--) {
        const candidato = candidatos.nth(i);
        if (await candidato.isVisible().catch(() => false)) {
          console.log("[INFO] Botão Fechar encontrado. Clicando...");

          await candidato.click({ force: true, timeout: 15000, noWaitAfter: true }).catch(async () => {
            const caixa = await candidato.boundingBox().catch(() => null);
            if (caixa) {
              await page.mouse.click(
                caixa.x + caixa.width / 2,
                caixa.y + caixa.height / 2
              ).catch(() => {});
            }
          });

          await aguardar(page, 2000);
          return true;
        }
      }
    }

    await aguardar(page, 300);
  }

  return false;
}

async function aguardarBotaoHabilitado(page, texto, timeout = 60000) {
  console.log(`[INFO] Aguardando botão ${texto} ficar habilitado...`);

  const botao = page.getByRole("button", {
    name: texto,
    exact: true
  }).first();

  await botao.waitFor({
    state: "visible",
    timeout
  });

  const inicio = Date.now();

  while (Date.now() - inicio < timeout) {

    const ariaDisabled = await botao.getAttribute("aria-disabled");
    const ariaBusy = await botao.getAttribute("aria-busy");
    const disabled = await botao.getAttribute("disabled");

    const habilitado =
      ariaDisabled !== "true" &&
      ariaBusy !== "true" &&
      disabled === null &&
      await botao.isEnabled().catch(() => false);

    if (habilitado) {

      console.log(`[SUCESSO] Botão ${texto} habilitado!`);

      return botao;
    }

    await aguardar(page, 300);
  }

  throw new Error(
    `O botão ${texto} não ficou habilitado dentro do tempo esperado.`
  );
}

async function executarFluxoWhatsApp(page) {

  console.log("\n==========================================");
  console.log("[ETAPA 17] FLUXO WHATSAPP BUSINESS");
  console.log("==========================================");

  // ETAPA 17.0 - ACESSAR CONTAS DO WHATSAPP
  console.log("\n[ETAPA 17.0] Acessando Contas do WhatsApp...");

  const linkWhatsApp = page.locator(
    'span[data-surface-wrapper="1"][data-surface*="WHATSAPP_BUSINESS_PRESENCE"] a[role="link"]'
  ).first();

  console.log("[INFO] Procurando elemento WhatsApp...");

  await linkWhatsApp.waitFor({
    state: "attached",
    timeout: 30000,
  });

  console.log("[INFO] Elemento encontrado!");

  const enderecoWhatsApp = await linkWhatsApp.getAttribute("href");

  console.log("[INFO] Endereço:", enderecoWhatsApp);

  await linkWhatsApp.waitFor({
    state: "visible",
    timeout: 20000,
  });

  const urlWhatsAppValida =
    !!enderecoWhatsApp &&
    (
      enderecoWhatsApp.includes("whatsapp_business_presence") ||
      enderecoWhatsApp.includes("whatsapp_accounts")
    );

  if (!urlWhatsAppValida) {
    throw new Error(
      "O link encontrado não corresponde às Contas do WhatsApp. URL: " + enderecoWhatsApp
    );
  }

  console.log("[INFO] Executando clique...");

  try {
    await linkWhatsApp.click({
      force: true,
      timeout: 15000,
      noWaitAfter: true,
    });

    console.log("[SUCESSO] Clique em Contas do WhatsApp!");

  } catch (erro) {
    console.log("[AVISO] Clique normal não funcionou.");
    console.log("[INFO] Tentando JavaScript...");

    await linkWhatsApp.evaluate(element => {
      element.click();
    });

    console.log("[SUCESSO] Clique via JavaScript!");
  }

  // ETAPA 17.0.1 - AGUARDAR CARREGAMENTO
  console.log("\n[ETAPA 17.0.1] Aguardando carregamento...");
  await aguardar(page, 5000);
  console.log("[INFO] URL atual:", page.url());

  // ETAPA 17.0.2 - FECHAR (SE APARECER EM 5S)
  console.log(
    "\n[ETAPA 17.0.2] Verificando botão Fechar por " +
    (CONFIG.tempoFechar / 1000) +
    "s..."
  );

  const fechou = await fecharSeAparecer(page, CONFIG.tempoFechar);

  if (fechou) {
    console.log("[SUCESSO] Botão Fechar clicado!");
    await aguardar(page, 2000);
  } else {
    console.log("[INFO] Botão Fechar não apareceu em 5s. Seguindo para o Adicionar.");
  }

  // ETAPA 17.1 - ADICIONAR
  console.log("\n[ETAPA 17.1] Adicionar...");

  const adicionou = await clicarSeAparecer(
    page,
    'div[role="button"][data-surface*="add-asset-by-asset-type"]',
    "Adicionar",
    CONFIG.timeout
  );

  if (!adicionou) {
    throw new Error("Botão Adicionar não foi clicado.");
  }

  // ETAPA 17.2 - CRIAR CONTA WHATSAPP
  console.log("\n[ETAPA 17.2] Criar conta do WhatsApp...");
  console.log("[INFO] Procurando texto do botão...");

  const textoCriar = page.getByText(
    "Criar conta do WhatsApp",
    { exact: true }
  ).first();

  try {
    await textoCriar.waitFor({
      state: "visible",
      timeout: 30000,
    });

    console.log("[INFO] Texto encontrado!");

  } catch (erro) {
    console.log("[ERRO] Texto não encontrado!");
    console.log("[INFO] Procurando pela descrição em inglês...");

    const textoIngles = page.getByText(
      "Create an account to connect to the WhatsApp Business Platform",
      { exact: true }
    ).first();

    await textoIngles.waitFor({
      state: "visible",
      timeout: 15000,
    });

    console.log("[INFO] Descrição em inglês encontrada!");
  }

  const botaoCriar = page.locator(
    'div.x6s0dn4.x78zum5.x1q0g3np.xozqiw3.x2lwn1j.xeuugli.x1iyjqo2.x8va1my.xjwep3j.x1t39747.x1wcsgtt.x1pczhz8.x1y1aw1k.xwib8y2.xmzvs34.xf159sx.x1qfufaz.x1w5wx5t.x1n2onr6.xo1l8bm.xbsr9hj.x1v911su'
  ).filter({
    hasText: "Criar conta do WhatsApp"
  }).first();

  console.log("[INFO] Procurando container completo...");

  await botaoCriar.waitFor({
    state: "visible",
    timeout: 15000,
  });

  console.log("[INFO] Container encontrado!");

  await botaoCriar.click({
    force: true,
    timeout: 15000,
    noWaitAfter: true,
  });

  console.log("[SUCESSO] Clique em Criar conta executado!");

  await aguardar(page, 3000);
  console.log("[INFO] URL atual:", page.url());

  // ETAPA 17.3 - SELECIONAR OUTRO
  console.log("\n[ETAPA 17.3] Selecionando Outro...");
  console.log("[INFO] Procurando dropdown...");

  const dropdownOutro = page.locator('div[role="combobox"]').last();

  await dropdownOutro.waitFor({
    state: "visible",
    timeout: CONFIG.timeout,
  });

  console.log("[INFO] Dropdown encontrado!");

  const campoOutroHandle = await dropdownOutro.elementHandle();

  console.log("[INFO] Abrindo dropdown...");

  await dropdownOutro.click();
  await aguardar(page, 700);

  const listaId = await campoOutroHandle.getAttribute("aria-owns");

  if (!listaId) {
    throw new Error("Lista de opções não identificada.");
  }

  console.log("[INFO] ID da lista:", listaId);

  const lista = page.locator(`#${listaId}`);

  await lista.waitFor({
    state: "visible",
    timeout: CONFIG.timeout,
  });

  console.log("[INFO] Lista aberta!");

  const opcaoOutro = lista.locator('[role="option"]').filter({
    hasText: /^Outro$/,
  }).first();

  let encontrado = false;

  console.log("[INFO] Procurando opção Outro...");

  for (let i = 0; i < 100; i++) {

    if (
      await opcaoOutro.count() > 0 &&
      await opcaoOutro.isVisible().catch(() => false)
    ) {
      encontrado = true;
      break;
    }

    await lista.evaluate(el => {
      el.scrollTop += 300;
    });

    await aguardar(page, 150);
  }

  if (!encontrado) {
    throw new Error("Opção Outro não encontrada na lista.");
  }

  console.log("[INFO] Opção Outro encontrada!");

  await opcaoOutro.click();
  await aguardar(page, 1200);
  await campoOutroHandle.dispose();

  console.log("[SUCESSO] Outro selecionado!");

  // ETAPA 17.4 - PRIMEIRO CONTINUAR
  console.log("\n[ETAPA 17.4] Primeiro Continuar...");

  const continuar1 = await aguardarBotaoHabilitado(page, "Continuar");

  await continuar1.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Primeiro Continuar clicado!");

  // ETAPA 17.5 - SELECIONAR NÚMERO VIRTUAL
  console.log("\n[ETAPA 17.5] Selecionando Usar somente um nome de exibição...");

  const textoNomeExibicao = page.getByText(
    "Usar somente um nome de exibição",
    { exact: true }
  ).first();

  await textoNomeExibicao.waitFor({
    state: "visible",
    timeout: CONFIG.timeout,
  });

  console.log("[INFO] Texto encontrado!");

  const containerNomeExibicao = textoNomeExibicao.locator("xpath=../..");

  await containerNomeExibicao.waitFor({
    state: "visible",
    timeout: 15000,
  });

  console.log("[INFO] Container localizado!");

  await containerNomeExibicao.scrollIntoViewIfNeeded();

  await containerNomeExibicao.click({
    force: true,
    timeout: 15000,
    noWaitAfter: true,
  });

  console.log("[SUCESSO] Usar somente um nome de exibição selecionado!");

  await aguardar(page, 1500);

  // ETAPA 17.6 - SEGUNDO CONTINUAR
  console.log("\n[ETAPA 17.6] Segundo Continuar...");

  const continuar2 = await aguardarBotaoHabilitado(page, "Continuar");

  await continuar2.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Segundo Continuar clicado!");

  // ETAPA 17.7 - AGUARDAR CONCLUIR
  console.log("\n[ETAPA 17.7] Aguardando Concluir...");

  const botaoConcluir = await aguardarBotaoHabilitado(page, "Concluir", 60000);

  console.log("[INFO] Botão Concluir habilitado!");

  // ETAPA 17.8 - ESPERAR 2 SEGUNDOS
  console.log("\n[ETAPA 17.8] Aguardando 2 segundos...");
  await aguardar(page, 2000);

  // ETAPA 17.9 - CLICAR CONCLUIR
  console.log("\n[ETAPA 17.9] Clicando em Concluir...");

  await botaoConcluir.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Botão Concluir clicado!");

  await aguardar(page, 3000);
  console.log("[INFO] URL atual:", page.url());

  // ETAPA 17.10 - CLICAR EM FECHAR
  console.log("\n[ETAPA 17.10] Procurando botão Fechar...");

  const textoFechar = page.getByText(
    "Fechar",
    { exact: true }
  ).last();

  await textoFechar.waitFor({
    state: "visible",
    timeout: CONFIG.timeout,
  });

  console.log("[INFO] Texto Fechar encontrado!");

  const botaoFechar = textoFechar.locator('xpath=ancestor::*[@role="button"][1]');

  await botaoFechar.waitFor({
    state: "visible",
    timeout: 20000,
  });

  console.log("[INFO] Container do botão encontrado!");

  await botaoFechar.scrollIntoViewIfNeeded();
  await aguardar(page, 500);

  console.log("[INFO] Verificando se o botão está habilitado...");

  const ariaDisabledFechar = await botaoFechar.getAttribute("aria-disabled");
  const disabledFechar = await botaoFechar.getAttribute("disabled");

  if (ariaDisabledFechar === "true" || disabledFechar !== null) {
    throw new Error("Botão Fechar está desabilitado.");
  }

  console.log("[INFO] Botão habilitado!");

  await botaoFechar.click({
    force: true,
    timeout: 15000,
    noWaitAfter: true,
  });

  console.log("[SUCESSO] Botão Fechar clicado!");

  await aguardar(page, 1500);
  console.log("[INFO] URL atual:", page.url());

  console.log("\n==========================================");
  console.log("[SUCESSO] FLUXO WHATSAPP EXECUTADO!");
  console.log("==========================================");
}

// ==========================================
// ETAPA 18 - VERIFICAÇÃO (ETAPAS 1 A 18)
// ==========================================

async function aguardarTextoVisivel(page, alvo, timeout = 10000) {
  const loc = typeof alvo === "string"
    ? page.getByText(alvo, { exact: true }).last()
    : page.getByText(alvo).last();

  return await loc.waitFor({ state: "visible", timeout })
    .then(() => loc)
    .catch(() => null);
}

async function aguardarBotaoHabilitadoElemento(botao, nome, timeout = CONFIG.timeout) {
  console.log(`[INFO] Aguardando ${nome} ficar habilitado...`);

  await botao.waitFor({
    state: "visible",
    timeout
  });

  const inicio = Date.now();

  while (Date.now() - inicio < timeout) {
    const ariaDisabled = await botao.getAttribute("aria-disabled");
    const disabled = await botao.getAttribute("disabled");

    const habilitado =
      ariaDisabled !== "true" &&
      disabled === null &&
      await botao.isEnabled().catch(() => false);

    if (habilitado) {
      console.log(`[SUCESSO] ${nome} habilitado!`);
      return botao;
    }

    await aguardar(botao.page(), 300);
  }

  throw new Error(`${nome} não ficou habilitado.`);
}

async function clicarAvancar(page, numero, espera = 3000) {
  console.log(`\n[ETAPA] Avançar ${numero}`);

  const botao = page.getByRole("button", {
    name: "Avançar",
    exact: true
  }).last();

  const apareceu = await botao
    .waitFor({ state: "visible", timeout: CONFIG.timeout })
    .then(() => true)
    .catch(() => false);

  if (!apareceu) {
    console.log(`[WARN] Botão Avançar ${numero} não apareceu (a tela pode já ter avançado).`);
    await aguardar(page, 1000);
    return false;
  }

  const habilitou = await aguardarBotaoHabilitadoElemento(botao, `Avançar ${numero}`)
    .then(() => true)
    .catch(() => false);

  if (!habilitou) {
    console.log(`[WARN] Botão Avançar ${numero} não habilitou.`);
    return false;
  }

  await aguardar(page, espera);

  await botao.click({
    force: true,
    timeout: 15000
  }).catch(async () => {
    const caixa = await botao.boundingBox().catch(() => null);
    if (caixa) {
      await page.mouse.click(caixa.x + caixa.width / 2, caixa.y + caixa.height / 2).catch(() => {});
    }
  });

  console.log(`[SUCESSO] Avançar ${numero} clicado!`);

  await aguardar(page, 1500);

  return true;
}

/**
 * Clique tolerante no "botão gordinho" Avançar (div[role=button][aria-label=Avançar]).
 * Se o botão não existir/estiver travado, avisa e segue.
 */
async function clicarBotaoAvancarGordinho(page, rotulo, espera = 3000) {
  console.log("\n==========================================");
  console.log(`[ETAPA] ${rotulo}`);
  console.log("==========================================");

  const botao = page.locator('div[role="button"][aria-label="Avançar"]').last();

  const apareceu = await botao
    .waitFor({ state: "visible", timeout: CONFIG.timeout })
    .then(() => true)
    .catch(() => false);

  if (!apareceu) {
    console.log(`[WARN] ${rotulo}: botão não apareceu (a tela pode já ter avançado).`);
    await aguardar(page, 1000);
    return false;
  }

  const habilitou = await aguardarBotaoHabilitadoElemento(botao, rotulo)
    .then(() => true)
    .catch(() => false);

  if (!habilitou) {
    console.log(`[WARN] ${rotulo}: botão não habilitou.`);
    return false;
  }

  await aguardar(page, espera);

  await botao.click({
    force: true,
    timeout: 15000
  }).catch(async () => {
    const caixa = await botao.boundingBox().catch(() => null);
    if (caixa) {
      await page.mouse.click(caixa.x + caixa.width / 2, caixa.y + caixa.height / 2).catch(() => {});
    }
  });

  console.log(`[SUCESSO] ${rotulo} CLICADO!`);

  await aguardar(page, 1500);

  return true;
}

async function aguardarAparecerEClicar(page, elemento, nome, espera = 3000) {
  console.log(`\n[ETAPA] Aguardando ${nome} aparecer...`);

  await elemento.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  console.log(`[SUCESSO] ${nome} apareceu!`);

  await elemento.scrollIntoViewIfNeeded();

  console.log(`[INFO] Aguardando ${espera}ms antes do clique...`);

  await aguardar(page, espera);

  await elemento.click({
    force: true,
    timeout: 15000
  });

  console.log(`[SUCESSO] ${nome} clicado!`);
}

async function aguardarRadioSelecionado(elemento, nome) {
  console.log(`[INFO] Confirmando seleção: ${nome}...`);

  await elemento.locator('input[type="radio"]').waitFor({
    state: "attached",
    timeout: CONFIG.timeout
  });

  await elemento.page().waitForFunction(
    (elemento) => {
      return elemento.querySelector('input[type="radio"]')?.checked === true;
    },
    await elemento.elementHandle(),
    { timeout: CONFIG.timeout }
  );

  console.log(`[SUCESSO] ${nome} selecionado!`);
}

function normalizarRotulo(texto) {
  return String(texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function selecionarRadioDocumento(page) {
  console.log("[INFO] Procurando radio \"Sim\" do documento...");

  const radios = page.locator('input[type="radio"]');
  const total = await radios.count();

  if (!total) {
    console.log("[WARN] Nenhum radio encontrado na etapa de documento. Pulando esta seleção...");
    return false;
  }

  // Mapeia índice -> rótulo (texto apontado por aria-labelledby)
  const mapaRotulos = await page.evaluate(() => {
    const elementos = [...document.querySelectorAll('input[type="radio"]')];
    return elementos.map((el) => {
      const ids = (el.getAttribute("aria-labelledby") || "")
        .split(/\s+/)
        .filter(Boolean);
      const texto = ids
        .map((id) => document.getElementById(id)?.innerText || "")
        .join(" ")
        .trim();
      return texto;
    });
  });

  const indicesSim = [];
  const indicesParciais = [];

  mapaRotulos.forEach((texto, indice) => {
    const rotulo = normalizarRotulo(texto);
    if (!rotulo) return;
    if (rotulo === "sim") indicesSim.push(indice);
    else if (/\bsim\b/.test(rotulo)) indicesParciais.push(indice);
  });

  const candidatos = indicesSim.length ? indicesSim : indicesParciais;

  let escolhido = null;

  if (candidatos.length) {
    console.log(`[INFO] Radio "Sim" localizado (${candidatos.length} candidato(s)).`);

    // Desempate por proximidade ao campo de arquivo
    const caixaArquivo = await page
      .locator('input[type="file"]')
      .last()
      .boundingBox()
      .catch(() => null);

    let menorDistancia = Infinity;

    for (const indice of candidatos) {
      const radio = radios.nth(indice);
      const visivel = await radio.isVisible().catch(() => false);
      if (!visivel) continue;

      if (!caixaArquivo) {
        escolhido = radio;
        break;
      }

      const caixa = await radio.boundingBox().catch(() => null);
      if (!caixa) continue;

      const distancia =
        Math.abs(caixa.y - caixaArquivo.y) +
        Math.abs(caixa.x - caixaArquivo.x);

      if (distancia < menorDistancia) {
        menorDistancia = distancia;
        escolhido = radio;
      }
    }
  }

  // Fallback: heurística por proximidade / último visível
  if (!escolhido) {
    console.log("[WARN] Radio \"Sim\" não encontrado pelo rótulo. Usando fallback.");

    const caixaArquivo = await page
      .locator('input[type="file"]')
      .last()
      .boundingBox()
      .catch(() => null);

    if (caixaArquivo) {
      let menorDistancia = Infinity;

      for (let i = 0; i < total; i++) {
        const radio = radios.nth(i);
        if (!(await radio.isVisible().catch(() => false))) continue;

        const caixa = await radio.boundingBox().catch(() => null);
        if (!caixa) continue;

        const distancia =
          Math.abs(caixa.y - caixaArquivo.y) +
          Math.abs(caixa.x - caixaArquivo.x);

        if (distancia < menorDistancia) {
          menorDistancia = distancia;
          escolhido = radio;
        }
      }
    }

    if (!escolhido) {
      for (let i = total - 1; i >= 0; i--) {
        const radio = radios.nth(i);
        if (await radio.isVisible().catch(() => false)) {
          escolhido = radio;
          break;
        }
      }
    }
  }

  if (!escolhido) {
    console.log("[WARN] Radio \"Sim\" do documento não encontrado. Pulando esta seleção...");
    return false;
  }

  await escolhido.scrollIntoViewIfNeeded();

  const ancestral = escolhido.locator('xpath=ancestor::*[@role="button"][1]');

  if (await ancestral.count().catch(() => 0)) {
    await ancestral.first().click({ force: true, timeout: 15000 }).catch(async () => {
      await escolhido.check({ force: true, timeout: 15000 });
    });
  } else {
    await escolhido.check({ force: true, timeout: 15000 }).catch(async () => {
      await escolhido.click({ force: true, timeout: 15000 });
    });
  }

  await page.waitForFunction(
    (el) => el.checked === true || el.getAttribute("aria-checked") === "true",
    await escolhido.elementHandle(),
    { timeout: 15000 }
  );

  console.log("[SUCESSO] Radio \"Sim\" do documento selecionado!");
  return true;
}

async function selecionarDocumentoEEnviarPDF(page, pdfPath) {
  console.log("\n==========================================");
  console.log("[ETAPA 18] SELECIONAR DOCUMENTO E ENVIAR PDF");
  console.log("==========================================");

  // 1. LOCALIZAR TIPO DE DOCUMENTO
  console.log("[INFO] Procurando tipo de documento...");

  const campoDocumento = page.getByText(
    "Selecione um tipo de documento",
    { exact: true }
  ).first();

  await campoDocumento.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  await campoDocumento.click({
    force: true,
    timeout: 15000
  });

  await aguardar(page, 1000);

  console.log("[SUCESSO] Campo de documento aberto!");

  // 2. SELECIONAR CNPJ
  console.log("[INFO] Procurando opção CNPJ...");

  const opcaoCNPJ = page.getByText(
    "Cadastro Nacional de Pessoa Jurídica (CNPJ)",
    { exact: true }
  ).last();

  await opcaoCNPJ.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  await opcaoCNPJ.click({
    force: true,
    timeout: 15000
  });

  await aguardar(page, 1000);

  console.log("[SUCESSO] Tipo de documento CNPJ selecionado!");

  // 3. LOCALIZAR CAMPO DE ARQUIVO
  console.log("[INFO] Procurando campo de upload...");

  const campoArquivo = page.locator('input[type="file"]').last();

  await campoArquivo.waitFor({
    state: "attached",
    timeout: CONFIG.timeout
  });

  console.log("[SUCESSO] Campo de upload encontrado!");

  // 4. ENVIAR PDF
  console.log("[INFO] Enviando PDF:", pdfPath);

  await campoArquivo.setInputFiles(pdfPath, { timeout: CONFIG.timeout });

  console.log("[SUCESSO] PDF enviado ao campo de upload!");

  await aguardar(page, 2000);

  // 4.1 SELECIONAR RADIO DO DOCUMENTO
  await selecionarRadioDocumento(page);

  await aguardar(page, 1000);

  // 5. CLICAR EM CARREGAR
  console.log("[INFO] Procurando botão Carregar...");

  const botaoCarregar = page.locator(
    '[aria-label="Carregar documentos para verificação"]'
  );

  await botaoCarregar.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  await botaoCarregar.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Botão Carregar acionado!");

  // 5.1 DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // 6. VERIFICAR SE A OPÇÃO SIM APARECE
  console.log("[INFO] Aguardando opção Sim por até 5 segundos...");

  const opcaoSim = page.getByText("Sim", { exact: true }).last();

  const simApareceu = await opcaoSim.waitFor({
    state: "visible",
    timeout: 5000
  }).then(() => true).catch(() => false);

  if (simApareceu) {
    console.log("[SUCESSO] Opção Sim encontrada!");

    await opcaoSim.scrollIntoViewIfNeeded();

    await opcaoSim.click({
      force: true,
      timeout: 15000
    });

    console.log("[SUCESSO] Opção Sim clicada!");
  } else {
    console.log("[INFO] Opção Sim não apareceu em 5 segundos.");
    console.log("[INFO] Pulando seleção e continuando...");
  }

  // 7. AGUARDAR BOTÃO AVANÇAR FICAR HABILITADO E CLICAR
  await clicarBotaoAvancarGordinho(page, "AVANÇAR APÓS ENVIO DO PDF", 1500);

  // 7.1 DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  await aguardar(page, 2000);

  console.log("[SUCESSO] ETAPA DE ENVIO E AVANÇO FINALIZADA!");
}

async function localizarCampoTelefoneVerificacao(page) {
  const inicio = Date.now();

  while (Date.now() - inicio < 20000) {
    // 1. Tenta pelo rótulo
    const porRotulo = page.getByLabel(/telefone/i).last();

    const achouRotulo = await porRotulo
      .waitFor({ state: "visible", timeout: 1000 })
      .then(() => true)
      .catch(() => false);

    if (achouRotulo) return porRotulo;

    // 2. Varredura: ignora CNPJ (aria-describedby) e código (maxlength=6)
    const inputs = page.locator('input[type="text"]');
    const total = await inputs.count();

    let candidato = null;
    let comCaraDeTelefone = null;

    for (let i = 0; i < total; i++) {
      const elemento = inputs.nth(i);

      if (!(await elemento.isVisible().catch(() => false))) continue;
      if ((await elemento.getAttribute("maxlength").catch(() => null)) === "6") continue;
      if (await elemento.getAttribute("aria-describedby").catch(() => null)) continue;

      const valor = (await elemento.inputValue().catch(() => "")) || "";

      if (/\(?\d{2}\)?\s?\d{4,5}-?\d{4}/.test(valor)) {
        comCaraDeTelefone = elemento;
      }

      candidato = elemento;
    }

    if (comCaraDeTelefone) return comCaraDeTelefone;
    if (candidato) return candidato;

    await aguardar(page, 500);
  }

  throw new Error("Campo de telefone da verificação não encontrado.");
}

async function atualizarTelefoneVerificacao(page, telefone) {
  console.log("[INFO] Procurando campo de telefone da verificação...");

  const campo = await localizarCampoTelefoneVerificacao(page);

  console.log("[INFO] Campo encontrado. Valor atual:", await campo.inputValue().catch(() => ""));

  await campo.scrollIntoViewIfNeeded();

  await campo.click({ force: true, timeout: 15000 });

  await campo.press("Control+A");
  await campo.press("Backspace");
  await campo.fill("");

  await aguardar(page, 400);

  await campo.pressSequentially(removerDDI(telefone), { delay: 80 });

  await aguardar(page, 800);

  const valorFinal = (await campo.inputValue().catch(() => "")) || "";

  const digitosDigitados = removerDDI(telefone);
  const digitosCampo = valorFinal.replace(/\D/g, "");

  if (!digitosCampo.includes(digitosDigitados)) {
    console.log("[WARN] Valor do campo não confere. Atual:", valorFinal);
  } else {
    console.log("[SUCESSO] Telefone atualizado na verificação:", valorFinal);
  }
}

async function localizarCampoTelefoneFormulario(page) {
  const inicio = Date.now();

  // 1) estrategia estavel: input de telefone
  const porTipo = page.locator('input[inputmode="tel"], input[autocomplete="tel"], input[type="tel"]').first();

  while (Date.now() - inicio < 20000) {
    if (await porTipo.isVisible().catch(() => false)) return porTipo;

    const inputs = page.locator('input[type="text"]');
    const total = await inputs.count();

    let candidato = null;

    for (let i = 0; i < total; i++) {
      const elemento = inputs.nth(i);

      if (!(await elemento.isVisible().catch(() => false))) continue;
      if ((await elemento.getAttribute("maxlength").catch(() => null)) === "6") continue;
      if (await elemento.getAttribute("aria-describedby").catch(() => null)) continue;

      const valor = (await elemento.inputValue().catch(() => "")) || "";

      // aceita com e sem DDI (10 a 13 dígitos)
      if (/^[0-9]{10,13}$/.test(valor.replace(/[^0-9]/g, ""))) {
        return elemento;
      }

      candidato = elemento;
    }

    if (candidato) return candidato;

    await aguardar(page, 500);
  }

  throw new Error("Campo de telefone do formulário não encontrado.");
}

async function campoTelefoneSumiu(page) {
  const inputs = page.locator('input[type="text"]');
  const total = await inputs.count().catch(() => 0);

  for (let i = 0; i < total; i++) {
    const elemento = inputs.nth(i);

    if (!(await elemento.isVisible().catch(() => false))) continue;
    if ((await elemento.getAttribute("maxlength").catch(() => null)) === "6") continue;
    if (await elemento.getAttribute("aria-describedby").catch(() => null)) continue;

    const valor = ((await elemento.inputValue().catch(() => "")) || "").replace(/\D/g, "");

    // 10 a 13 dígitos = ainda é o campo de telefone (com ou sem DDI)
    if (/^\d{10,13}$/.test(valor)) return false;
  }

  return true;
}

async function telaAvancou(page) {
  const texto = await page.getByText(TEXTO_ETAPA13).last().isVisible().catch(() => false);
  if (texto) return true;

  const marcadores = [
    "Mensagem de texto (SMS)",
    "Selecione um tipo de documento",
    "Cadastro Nacional de Pessoa Jurídica (CNPJ)"
  ];

  for (const marcador of marcadores) {
    const visivel = await page.getByText(marcador, { exact: true }).last()
      .isVisible().catch(() => false);
    if (visivel) return true;
  }

  if (await campoTelefoneSumiu(page)) return true;

  return false;
}

async function aguardarAvancoTela(page, timeout = 12000) {
  const inicio = Date.now();
  while (Date.now() - inicio < timeout) {
    if (await telaAvancou(page)) return true;
    await aguardar(page, 500);
  }
  return false;
}

async function trocarNumeroNoPasso5(page) {
  console.log("\n==========================================");
  console.log("[ETAPA 12.1] COLANDO NÚMERO CAPTURADO NO FORMULÁRIO");
  console.log("==========================================");

  const campo = await localizarCampoTelefoneFormulario(page);

  const valorAtual = ((await campo.inputValue().catch(() => "")) || "").replace(/\D/g, "");

  let bruto = ESTADO.numeroAtual || "";

  if (bruto) {
    console.log("[INFO] Reutilizando número já capturado (com DDI):", bruto);
  } else {
    console.log("[WARN] Nenhum número capturado em ESTADO. Gerando um novo...");

    let ddd = ESTADO.ddd;

    if (!ddd && valorAtual.length >= 10) {
      ddd = valorAtual.slice(0, 2);
      console.log("[INFO] DDD herdado do número atual:", ddd);
    }

    if (!ddd) {
      throw new Error("DDD indisponível para gerar número.");
    }

    const gerado = await gerarNumeroVirtual(ESTADO.context, ddd);

    bruto = gerado.numero;

    ESTADO.paginaVirtual = gerado.pagina;
    ESTADO.numeroAtual = bruto;
    ESTADO.linhaNumero = gerado.linha;

    console.log("[SUCESSO] Número gerado (fallback):", bruto);
  }

  // Remove o código do país antes de colar no formulário
  const numero = removerDDI(bruto);

  console.log("[INFO] Número sem DDI a ser colado:", numero);

  await page.bringToFront();

  await campo.scrollIntoViewIfNeeded();

  await campo.click({ force: true, timeout: 15000 });

  await campo.press("Control+A");
  await campo.press("Backspace");
  await campo.fill("");

  await aguardar(page, 500);

  console.log("[INFO] Campo limpo. Valor atual:", await campo.inputValue().catch(() => ""));

  await campo.click({ force: true, timeout: 15000 });

  await campo.pressSequentially(numero, { delay: 80 });

  await aguardar(page, 800);

  let valorFinal = (await campo.inputValue().catch(() => "")) || "";

  if (!valorFinal.replace(/\D/g, "").includes(numero)) {
    console.log("[WARN] Digitação não conferiu. Aplicando por fill. Atual:", valorFinal);

    await campo.fill(numero).catch(() => {});
    await aguardar(page, 400);

    valorFinal = (await campo.inputValue().catch(() => "")) || "";
  }

  // Encosta no campo e sai, só para o formulário comitar o valor
  await page.keyboard.press("End").catch(() => {});
  await page.keyboard.press("Tab").catch(() => {});
  await aguardar(page, 600);

  const digitosFinal = valorFinal.replace(/\D/g, "");

  if (!digitosFinal.includes(numero)) {
    console.log("[WARN] Valor do campo não confere. Atual:", valorFinal);
  } else if (digitosFinal.startsWith("55")) {
    console.log("[WARN] Campo ficou com DDI. Valor atual:", valorFinal);
  } else {
    console.log("[SUCESSO] Número capturado aplicado no formulário (sem DDI):", valorFinal);
  }

  ESTADO.smsFalhou = false;
}

async function avancarDaEtapaTelefone(page, opcoes = {}) {
  const TENTATIVAS = 6;
  const trocar = !!opcoes.trocarNumero;

  // Guarda o número que já está no campo
  const campoInicial = await localizarCampoTelefoneFormulario(page).catch(() => null);

  let numeroOriginal = "";

  if (campoInicial) {
    numeroOriginal = ((await campoInicial.inputValue().catch(() => "")) || "").replace(/\D/g, "");
    console.log("[INFO] Número já presente no formulário:", numeroOriginal || "(vazio)");
  }

  // Se temos número virtual capturado (ESTADO.numeroAtual) e o campo não bate com ele,
  // aplica o número virtual (sem DDI) já na primeira passagem
  const numeroVirtualSemDDI = ESTADO.numeroAtual ? removerDDI(ESTADO.numeroAtual) : "";
  const deveAplicarVirtual = numeroVirtualSemDDI && numeroOriginal !== numeroVirtualSemDDI;

  if (deveAplicarVirtual) {
    console.log("[INFO] Aplicando número virtual capturado na primeira passagem:", numeroVirtualSemDDI);
    await trocarNumeroNoPasso5(page);
    // Atualiza numeroOriginal após a troca
    numeroOriginal = numeroVirtualSemDDI;
  }

  // Segunda passagem: força a troca se solicitado
  if (trocar) {
    await trocarNumeroNoPasso5(page);
  }

  let pularChecagemInicial = trocar;

  for (let tentativa = 1; tentativa <= TENTATIVAS; tentativa++) {

    if (!pularChecagemInicial && (await telaAvancou(page))) {
      console.log("[SUCESSO] Tela seguinte já está visível.");
      return;
    }

    pularChecagemInicial = false;

    const campo = await localizarCampoTelefoneFormulario(page).catch(() => null);

    if (campo) {
      const digitos = ((await campo.inputValue().catch(() => "")) || "").replace(/\D/g, "");

      if (digitos.length < 10) {
        const numero = trocar
          ? removerDDI(ESTADO.numeroAtual || "")
          : numeroOriginal;

        if (numero) {
          console.log("[WARN] Campo de telefone vazio. Reaplicando:", numero);
          await campo.click({ force: true, timeout: 15000 }).catch(() => {});
          await campo.pressSequentially(numero, { delay: 80 }).catch(() => {});
          await aguardar(page, 600);
        }
      } else {
        await campo.click({ force: true, timeout: 15000 }).catch(() => {});
        await page.keyboard.press("End").catch(() => {});
        await page.keyboard.press("Tab").catch(() => {});
        await aguardar(page, 600);
      }
    }

    // Segunda passagem: se continuar travado, reaplica o número capturado
    if (trocar && tentativa === 4 && ESTADO.numeroAtual) {
      console.log("[WARN] Avanço não funcionou. Reaplicando o número capturado...");
      try {
        await trocarNumeroNoPasso5(page);
      } catch (e) {
        console.log("[WARN] Não foi possível reaplicar o número:", e.message);
      }
    }

    const botaoDiv = page.locator('div[role="button"][aria-label="Avançar"]').last();

    const alvoBotao = (await botaoDiv.count().catch(() => 0))
      ? botaoDiv
      : page.getByRole("button", { name: "Avançar", exact: true }).last();

    const habilitado = await aguardarBotaoHabilitadoElemento(
      alvoBotao,
      `Avançar 5 (tentativa ${tentativa})`,
      25000
    ).then(() => true).catch(() => false);

    if (!habilitado) {
      console.log("[WARN] Botão não habilitou nesta tentativa.");
      await aguardar(page, 1500);
      continue;
    }

    await aguardar(page, 2000);

    await alvoBotao.click({ force: true, timeout: 15000 }).catch(async () => {
      const caixa = await alvoBotao.boundingBox().catch(() => null);
      if (caixa) {
        await page.mouse.click(
          caixa.x + caixa.width / 2,
          caixa.y + caixa.height / 2
        ).catch(() => {});
      }
    });

    // DESAFIO HUMANO / VERIFY (SE APARECER)
    await tratarRecaptchaVerify(page);

    if (await aguardarAvancoTela(page, 12000)) return;

    console.log(`[WARN] Tela não avançou (${tentativa}/${TENTATIVAS}). Repetindo...`);

    if (tentativa >= 3) {
      await dumpEstado(page, "travou_avanco5");
    }

    await aguardar(page, 1200);
  }

  await dumpEstado(page, "falha_avanco5");

  throw new Error("Não foi possível avançar da tela de telefone (Avançar 5).");
}

// ==========================================
// ETAPA 13 - MINHA EMPRESA NÃO ESTÁ NA LISTA
// ==========================================

/**
 * Tenta localizar e marcar o radio "Minha empresa não está na lista"
 * dentro da janela informada. Retorna true se marcou.
 */
async function tentarSelecionarMinhaEmpresaNaoLista(page, janelaMs) {
  const inicio = Date.now();

  while (Date.now() - inicio < janelaMs) {
    const texto = page.getByText(TEXTO_ETAPA13).last();

    const visivel = await texto.isVisible().catch(() => false);

    if (visivel) {
      const alvo = texto.locator('xpath=ancestor::*[@role="button"][1]');

      if (await alvo.count().catch(() => 0)) {
        await alvo.scrollIntoViewIfNeeded().catch(() => {});
        await alvo.click({ force: true, timeout: 5000 }).catch(() => {});

        const marcou = await page.waitForFunction(() => {
          const re = /minha empresa n[ãa]o est[áa] na lista/i;

          return [...document.querySelectorAll('[role="button"]')].some((el) =>
            re.test(el.innerText || "") &&
            el.querySelector('input[type="radio"]')?.checked === true
          );
        }, null, { timeout: 4000 }).then(() => true).catch(() => false);

        if (marcou) return true;
      }
    }

    await aguardar(page, 400);
  }

  return false;
}

async function selecionarMinhaEmpresaNaoLista(page) {
  console.log("\n==========================================");
  console.log("[ETAPA 13] MINHA EMPRESA NÃO ESTÁ NA LISTA");
  console.log("==========================================");

  // Espera o bloco aparecer na tela
  const textoMinhaEmpresaEtapa13 = page.getByText(TEXTO_ETAPA13).last();

  const apareceu = await textoMinhaEmpresaEtapa13.waitFor({
    state: "visible",
    timeout: 60000
  }).then(() => true).catch(() => false);

  if (!apareceu) {
    await dumpEstado(page, "falha_etapa13_sumiu");
    throw new Error("Bloco \"Minha empresa não está na lista\" não apareceu.");
  }

  console.log("[SUCESSO] Minha empresa não está na lista apareceu!");

  for (let rodada = 1; rodada <= MAX_RODADAS_ETAPA13; rodada++) {

    console.log(`[INFO] Rodada ${rodada}/${MAX_RODADAS_ETAPA13} - tentando marcar em ${JANELA_TENTATIVA_ETAPA13 / 1000}s...`);

    if (await tentarSelecionarMinhaEmpresaNaoLista(page, JANELA_TENTATIVA_ETAPA13)) {
      console.log("[SUCESSO] Minha empresa não está na lista selecionada!");
      await aguardar(page, 1000);
      return;
    }

    // Não conseguiu marcar na janela: verifica o Avançar
    console.log("[WARN] Não marcou na janela. Verificando botão Avançar...");

    const botaoAvancar = page.locator('div[role="button"][aria-label="Avançar"]').last();

    if (!(await botaoAvancar.count().catch(() => 0))) {
      console.log("[INFO] Botão Avançar não está na tela. Repetindo a etapa...");
      await aguardar(page, 1000);
      continue;
    }

    const habilitado = await esperarElementoHabilitado(botaoAvancar, 5000);

    if (!habilitado) {
      console.log("[INFO] Avançar ainda desabilitado. Repetindo a etapa...");
      await aguardar(page, 1000);
      continue;
    }

    console.log("[INFO] Avançar habilitado. Aguardando 2 segundos...");
    await aguardar(page, 2000);

    console.log("[INFO] Clicando em Avançar e voltando para a etapa 13...");
    await botaoAvancar.click({ force: true, timeout: 15000 }).catch(async () => {
      const caixa = await botaoAvancar.boundingBox().catch(() => null);
      if (caixa) {
        await page.mouse.click(
          caixa.x + caixa.width / 2,
          caixa.y + caixa.height / 2
        ).catch(() => {});
      }
    });

    // DESAFIO HUMANO / VERIFY (SE APARECER)
    await tratarRecaptchaVerify(page);

    await aguardar(page, 2000);

    // Garante que o bloco voltou a aparecer antes de tentar de novo
    await page.getByText(TEXTO_ETAPA13).last()
      .waitFor({ state: "visible", timeout: 20000 })
      .catch(() => {});
  }

  await dumpEstado(page, "falha_etapa13");
  throw new Error("Não foi possível selecionar \"Minha empresa não está na lista\".");
}

// ==========================================
// DETECÇÃO DA ETAPA ATUAL PELO NOME NA TELA
// (as etapas podem mudar de ordem)
// ==========================================

const ETAPAS_VERIFICACAO = [
  { chave: "documento", regex: /carregar documentos/i },
  { chave: "empresa",   regex: /selecione sua empresa/i },
  { chave: "smsEscolha", regex: /verifique com um documento e uma verifica[çc][ãa]o de conex[ãa]o/i },
  { chave: "tipoEmpresa", regex: /selecione o tipo da sua empresa/i },
  { chave: "dadosEmpresa", regex: /adicionar dados da empresa/i },
  { chave: "infoContato",  regex: /informa[çc][õo]es de contato/i },
];

/**
 * Lê o texto visível da página e devolve a chave da etapa atual:
 * "documento", "empresa", "smsEscolha", "telefone", "sms" (tela final) ou null.
 * A ordem de prioridade evita confundir etapas que compartilham textos.
 */
async function detectarEtapaAtual(page) {
  // Tela final: botão Enviar SMS visível
  const btnEnviarSMS = page.locator('div[role="button"][aria-label="Enviar SMS"]').last();
  if (await btnEnviarSMS.isVisible().catch(() => false)) return "sms";

  // Tela de confirmacao do telefone (tambem e a tela final)
  const textoConfirme = page.getByText(/confirme o n[uú]mero do telefone/i).last();
  if (await textoConfirme.isVisible().catch(() => false)) return "sms";

  const texto = await page.evaluate(() => {
    const visivel = (el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    return [...document.querySelectorAll('h1, h2, h3, span, div[role="heading"], [role="dialog"]')]
      .filter(visivel)
      .map((el) => el.innerText || "")
      .join(" \n ");
  }).catch(() => "");

  const achada = ETAPAS_VERIFICACAO.find((e) => e.regex.test(texto));
  if (achada) return achada.chave;

  // Etapa de telefone: campo de telefone visível
  const campoTelefone = await localizarCampoTelefoneFormulario(page).catch(() => null);
  if (campoTelefone) return "telefone";

  // Etapa de escolha do SMS (opção visível)
  const opcaoSMS = page.locator('div[role="button"]').filter({ hasText: "Mensagem de texto (SMS)" }).last();
  if (await opcaoSMS.isVisible().catch(() => false)) return "smsEscolha";

  return null;
}

// ==========================================
// EXECUÇÃO DAS ETAPAS PELO NOME NA TELA
// ==========================================

// Executa a etapa de "Selecione sua empresa" (minha empresa não está na lista).
async function executarEtapaEmpresa(page) {
  await selecionarMinhaEmpresaNaoLista(page);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  await clicarBotaoAvancarGordinho(page, "BOTÃO GORDINHO AVANÇAR (EMPRESA)", 3000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);
}

// Executa a etapa de telefone (número já presente) e avança.
async function executarEtapaTelefone(page, opcoes = {}) {
  await avancarDaEtapaTelefone(page, {
    trocarNumero: opcoes.trocarNumeroNoPasso5
  });

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);
}

// Executa a etapa de "Verifique com um documento e uma verificação de conexão"
// (seleciona Mensagem de texto SMS e avança).
async function executarEtapaVerificacaoConexao(page) {
  console.log("\n==========================================");
  console.log("[ETAPA] MENSAGEM DE TEXTO (SMS)");
  console.log("==========================================");

  const opcaoSMS = page.locator('div[role="button"]').filter({
    hasText: "Mensagem de texto (SMS)"
  }).last();

  await aguardarAparecerEClicar(page, opcaoSMS, "MENSAGEM DE TEXTO (SMS)", 3000);

  await aguardarRadioSelecionado(opcaoSMS, "Mensagem de texto (SMS)");

  await aguardar(page, 1000);

  await clicarBotaoAvancarGordinho(page, "BOTÃO GORDINHO AVANÇAR (VERIFICAÇÃO)", 3000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);
}

// Executa a etapa de "Carregar documentos" (envia o PDF e avança).
async function executarEtapaDocumento(page, pdfProvider) {
  console.log("\n==========================================");
  console.log("[ETAPA 18] SELECIONAR DOCUMENTO E ENVIAR PDF");
  console.log("==========================================");

  const pdfPath = await pdfProvider();

  console.log("[INFO] Voltando para a aba do Facebook (verificacao) para selecionar o documento...");
  await ativarAba(page);
  await page.bringToFront().catch(() => {});
  await aguardar(page, 800);

  await selecionarDocumentoEEnviarPDF(page, pdfPath);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);
}

// "Selecione o tipo da sua empresa": marca Empresa privada e avança.
async function executarEtapaTipoEmpresa(page) {
  console.log("");
  console.log("==========================================");
  console.log("[ETAPA] SELECIONAR TIPO DA EMPRESA (PRIVADA)");
  console.log("==========================================");

  const textoEmpresa = page.getByText(
    "Uma empresa privada, como uma Empresa de Responsabilidade Limitada (LLC).",
    { exact: true }
  ).first();

  await textoEmpresa.waitFor({ state: "visible", timeout: CONFIG.timeout });

  const empresaPrivada = textoEmpresa.locator('xpath=ancestor::*[@role="button"][1]');

  await empresaPrivada.waitFor({ state: "visible", timeout: 15000 });

  console.log("[INFO] Empresa privada encontrada!");

  await aguardar(page, 1500);

  await empresaPrivada.click({ force: true, timeout: 15000 });

  console.log("[INFO] Clique em Empresa privada executado!");

  await page.waitForFunction(() => {
    return [...document.querySelectorAll('input[type="radio"]')]
      .some(radio => radio.checked);
  }, null, { timeout: 15000 }).catch(() => {});

  console.log("[SUCESSO] Opção de empresa selecionada!");

  await tratarRecaptchaVerify(page);

  await clicarBotaoAvancarGordinho(page, "BOTÃO GORDINHO AVANÇAR (TIPO EMPRESA)", 3000);
}

// "Adicionar dados da empresa":
// - se a tela pedir endereço ("Adicione o endereço da organização"), só avança;
// - senão, preenche o CNPJ e avança.
async function executarEtapaDadosEmpresa(page, cnpjFormatado) {
  console.log("");
  console.log("==========================================");
  console.log("[ETAPA] ADICIONAR DADOS DA EMPRESA");
  console.log("==========================================");

  // "Adicionar dados da empresa" + "Informações de contato" na mesma tela:
  // cola o número do número virtual e avança.
  const pedindoContato = await page
    .getByText(/informa[çc][õo]es de contato/i)
    .last()
    .isVisible()
    .catch(() => false);

  if (pedindoContato) {
    console.log("[INFO] Tela de contato detectada. Colando o número virtual...");
    await avancarDaEtapaTelefone(page, { trocarNumero: true });
    await tratarRecaptchaVerify(page);
    return;
  }

  const pedindoEndereco = await page
    .getByText(/adicione o endere[çc]o da organiza[çc][ãa]o|endere[çc]o/i)
    .last()
    .isVisible()
    .catch(() => false);

  if (pedindoEndereco) {
    console.log("[INFO] Tela de endereço detectada. Apenas avançando...");
    await clicarBotaoAvancarGordinho(page, "BOTÃO GORDINHO AVANÇAR (ENDEREÇO)", 3000);
    return;
  }

  if (!cnpjFormatado) {
    console.log("[WARN] CNPJ não informado nesta rodada. Apenas avançando...");
    await clicarBotaoAvancarGordinho(page, "BOTÃO GORDINHO AVANÇAR (DADOS EMPRESA)", 3000);
    return;
  }

  console.log("[INFO] Tela de CNPJ detectada. Preenchendo...");

  const campo = page.locator('input[type="text"][aria-describedby]').first();

  const apareceu = await campo
    .waitFor({ state: "visible", timeout: 20000 })
    .then(() => true)
    .catch(() => false);

  if (apareceu) {
    await campo.fill(cnpjFormatado).catch(() => {});
    await aguardar(page, 800);
    console.log("[SUCESSO] CNPJ preenchido:", await campo.inputValue().catch(() => cnpjFormatado));
  } else {
    await preencherCNPJ(page, cnpjFormatado).catch((e) => {
      console.log("[WARN] Não foi possível preencher o CNPJ: " + e.message);
    });
  }

  await tratarRecaptchaVerify(page);

  await clicarBotaoAvancarGordinho(page, "BOTÃO GORDINHO AVANÇAR (DADOS EMPRESA)", 3000);
}

// "Informações de contato": garante o número virtual no campo e avança.
async function executarEtapaInfoContato(page, opcoes = {}) {
  console.log("");
  console.log("==========================================");
  console.log("[ETAPA] INFORMAÇÕES DE CONTATO (NÚMERO)");
  console.log("==========================================");

  await avancarDaEtapaTelefone(page, { trocarNumero: true });

  await tratarRecaptchaVerify(page);
}

// Laço: lê o nome da etapa na tela e executa a ação correspondente
// até chegar na tela de Enviar SMS (ou o limite de rodadas).
async function executarEtapasPorNome(page, cnpjFormatado, pdfProvider, opcoes = {}) {
  const MAX_RODADAS = 20;
  let etapaDocumentoFeita = false;
  let ultimaChave = null;
  let repetidas = 0;

  for (let rodada = 1; rodada <= MAX_RODADAS; rodada++) {
    const chave = await detectarEtapaAtual(page);

    console.log("[INFO] Rodada " + rodada + "/" + MAX_RODADAS + " - etapa detectada: " + (chave || "desconhecida"));

    // Chegou na tela final (Enviar SMS): para aqui.
    if (chave === "sms") {
      console.log("[SUCESSO] Tela de Enviar SMS alcançada.");
      break;
    }

    // Mesma etapa repetida várias vezes seguidas: evita loop infinito.
    if (chave && chave === ultimaChave) repetidas++;
    else repetidas = 0;
    ultimaChave = chave;

    try {
      if (chave === "empresa") {
        await executarEtapaEmpresa(page);
      } else if (chave === "telefone") {
        await executarEtapaTelefone(page, opcoes);
      } else if (chave === "smsEscolha") {
        await executarEtapaVerificacaoConexao(page);
      } else if (chave === "tipoEmpresa") {
        await executarEtapaTipoEmpresa(page);
      } else if (chave === "dadosEmpresa") {
        await executarEtapaDadosEmpresa(page, cnpjFormatado);
      } else if (chave === "infoContato") {
        await executarEtapaInfoContato(page, opcoes);
      } else if (chave === "documento") {
        if (etapaDocumentoFeita) {
          console.log("[WARN] Etapa de documento já foi executada. Avançando...");
          await clicarBotaoAvancarGordinho(page, "AVANÇAR (DOCUMENTO REPETIDO)", 2000);
        } else {
          await executarEtapaDocumento(page, pdfProvider);
          etapaDocumentoFeita = true;
          ESTADO.documentoEnviadoNestaRodada = true;
        }
      } else {
        // Etapa não reconhecida: tenta avançar e segue
        console.log("[WARN] Etapa não reconhecida. Tentando avançar...");
        await clicarBotaoAvancarGordinho(page, "AVANÇAR (ETAPA DESCONHECIDA)", 2000);
      }
    } catch (e) {
      console.log("[WARN] Falha ao executar a etapa '" + (chave || "desconhecida") + "': " + e.message);
      await dumpEstado(page, "falha_etapa_" + (chave || "desconhecida")).catch(() => {});
      // Tenta avançar para não travar o fluxo
      await clicarBotaoAvancarGordinho(page, "AVANÇAR (APÓS FALHA)", 2000).catch(() => {});
    }

    // Desafio humano pode aparecer entre etapas
    await tratarRecaptchaVerify(page);
    await aguardar(page, 1500);
  }

  return page;
}

async function executarPasso5Ao18(page, cnpjFormatado, pdfProvider, opcoes = {}) {

  // ==========================================
  // ETAPA 5 - CLICAR EM COMEÇAR
  // ==========================================

  console.log("\n[ETAPA 5] Procurando Começar...");

  const botaoComecar = page.getByRole("button", {
    name: "Começar",
    exact: true
  });

  await botaoComecar.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  console.log("[INFO] Começar encontrado!");

  await aguardar(page, 3000);

  await botaoComecar.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Começar clicado!");

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 6 - PRIMEIRO AVANÇAR
  // ==========================================

  await clicarAvancar(page, 1, 4000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPAS SEGUINTES - SEGUE PELO NOME NA TELA
  // (a ordem muda, então cada etapa é detectada antes de executar)
  // ==========================================

  await executarEtapasPorNome(page, cnpjFormatado, pdfProvider, opcoes);

  // ==========================================
  // ETAPA 19 - ENVIAR SMS
  // ==========================================

  // Chegou na tela de confirmacao do telefone? Se nao, verifica de novo.
  let chaveAtual = await detectarEtapaAtual(page);

  if (chaveAtual !== "sms") {
    console.log("[WARN] Tela de Enviar SMS ainda não apareceu (etapa: " + (chaveAtual || "desconhecida") + "). Tentando continuar...");

    await executarEtapasPorNome(page, cnpjFormatado, pdfProvider, opcoes).catch(() => {});

    chaveAtual = await detectarEtapaAtual(page);
  }

  if (chaveAtual !== "sms") {
    await dumpEstado(page, "sm_sem_tela_sms");
    throw new Error("Não foi possível chegar na tela de Enviar SMS (etapa atual: " + (chaveAtual || "desconhecida") + ").");
  }

  await clicarEnviarSMS(page);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 20 - AGUARDAR CÓDIGO E AVANÇAR
  // ==========================================

  const resultadoSMS = await tratarCodigoSMS(
    ESTADO.context,
    page,
    ESTADO.paginaVirtual || null,
    ESTADO.linhaNumero || null
  );

  page = resultadoSMS.page;

  if (!resultadoSMS.codigo) {
    console.log("[WARN] Código SMS não recebido. Renovando o número e refazendo a verificação...");

    const renovacao = await renovarNumeroEReexecutar(page, ESTADO.context, cnpjFormatado);

    page = renovacao.page;

    const segunda = await executarPasso5Ao18(
      page,
      cnpjFormatado,
      async () => {
        console.log("[INFO] Gerando novo PDF com o número atual: " + ESTADO.numeroAtual);
        return await consultarReceitaFederal(
          ESTADO.context,
          cnpjFormatado,
          formatarTelefone(ESTADO.numeroAtual)
        ).then((r) => r.pdfPath);
      },
      { trocarNumeroNoPasso5: false }
    );

    page = segunda;

    await clicarEnviarSMS(page);

    const segundaSMS = await tratarCodigoSMS(
      ESTADO.context,
      page,
      ESTADO.paginaVirtual || null,
      ESTADO.linhaNumero || null
    );

    page = segundaSMS.page;

    if (!segundaSMS.codigo) {
      console.log("[WARN] Código SMS não recebido na segunda passagem. Encerrando.");
      return page;
    }
  }

  await tratarRecaptchaVerify(page);
  await tratarRecaptchaVerify(page);

  return page;
}

// (código antigo abaixo desativado)
async function executarPasso5Ao18Antigo(page, cnpjFormatado, pdfProvider, opcoes = {}) {

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 7 - SELECIONAR EMPRESA PRIVADA
  // ==========================================

  console.log("\n[ETAPA 7] Procurando Empresa privada...");

  const textoEmpresa = page.getByText(
    "Uma empresa privada, como uma Empresa de Responsabilidade Limitada (LLC).",
    { exact: true }
  ).first();

  await textoEmpresa.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  const empresaPrivada = textoEmpresa.locator('xpath=ancestor::*[@role="button"][1]');

  await empresaPrivada.waitFor({
    state: "visible",
    timeout: 15000
  });

  console.log("[INFO] Empresa privada encontrada!");

  await aguardar(page, 5000);

  await empresaPrivada.click({
    force: true,
    timeout: 15000
  });

  console.log("[INFO] Clique em Empresa privada executado!");

  await page.waitForFunction(() => {
    return [...document.querySelectorAll('input[type="radio"]')]
      .some(radio => radio.checked);
  }, null, { timeout: 15000 });

  console.log("[SUCESSO] Opção de empresa selecionada!");

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 8 - SEGUNDO AVANÇAR
  // ==========================================

  await clicarAvancar(page, 2, 2000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 9 - PREENCHER CNPJ
  // ==========================================

  console.log("\n[ETAPA 9] Procurando campo CNPJ...");

  const campoCNPJ = page.locator('input[type="text"][aria-describedby]').first();

  await campoCNPJ.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  console.log("[INFO] Campo CNPJ encontrado!");

  await campoCNPJ.fill(cnpjFormatado);

  console.log("[SUCESSO] CNPJ preenchido!");

  await aguardar(page, 1000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 10 - TERCEIRO AVANÇAR
  // ==========================================

  await clicarAvancar(page, 3, 3000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 11 - QUARTO AVANÇAR
  // ==========================================

  await clicarAvancar(page, 4, 3000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 12 - QUINTO AVANÇAR (TELA DE TELEFONE)
  // ==========================================

  await avancarDaEtapaTelefone(page, {
    trocarNumero: opcoes.trocarNumeroNoPasso5
  });

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 13 - MINHA EMPRESA NÃO ESTÁ NA LISTA
  // ==========================================

  await selecionarMinhaEmpresaNaoLista(page);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 14 - BOTÃO GORDINHO AVANÇAR
  // ==========================================

  await clicarBotaoAvancarGordinho(page, "BOTÃO GORDINHO AVANÇAR", 3000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 16 - MENSAGEM DE TEXTO SMS
  // ==========================================

  console.log("\n==========================================");
  console.log("[ETAPA 16] SELECIONAR MENSAGEM DE TEXTO SMS");
  console.log("==========================================");

  const opcaoSMS = page.locator('div[role="button"]').filter({
    hasText: "Mensagem de texto (SMS)"
  }).last();

  await aguardarAparecerEClicar(page, opcaoSMS, "MENSAGEM DE TEXTO (SMS)", 3000);

  await aguardarRadioSelecionado(opcaoSMS, "Mensagem de texto (SMS)");

  await aguardar(page, 1000);

  // ==========================================
  // ETAPA 17 - BOTÃO GORDINHO AVANÇAR FINAL
  // ==========================================

  await clicarBotaoAvancarGordinho(page, "BOTÃO GORDINHO AVANÇAR FINAL", 3000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);
  // ==========================================
  // ETAPA 18 - SELECIONAR DOCUMENTO E ENVIAR PDF
  // ==========================================

  console.log("\n==========================================");
  console.log("[ETAPA 18] SELECIONAR DOCUMENTO E ENVIAR PDF");
  console.log("==========================================");

  const pdfPath = await pdfProvider();

  // PDF gerado (a aba da Receita pode ter ficado na frente): voltar para a aba do Facebook visivel
  console.log("[INFO] Voltando para a aba do Facebook (verificacao) para selecionar o documento...");
  await ativarAba(page);
  await page.bringToFront().catch(() => {});
  await aguardar(page, 800);


  await selecionarDocumentoEEnviarPDF(page, pdfPath);

  // DESAFIO HUMANO / VERIFY (SE APARECER)

  // ==========================================
  // ETAPA 19 - ENVIAR SMS
  // ==========================================

  await clicarEnviarSMS(page);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPA 20 - AGUARDAR CÓDIGO E AVANÇAR
  // ==========================================

  const resultadoSMS = await tratarCodigoSMS(
    ESTADO.context,
    page,
    ESTADO.paginaVirtual || null,
    ESTADO.linhaNumero || null
  );

  page = resultadoSMS.page;

  if (!resultadoSMS.codigo) {
    console.log("[WARN] Código SMS não recebido. Encerrando sem confirmar a verificação.");
    return page;
  }

  // ==========================================
  // DESAFIO HUMANO / VERIFY (SE APARECER)
  // ==========================================

  await tratarRecaptchaVerify(page);
  await tratarRecaptchaVerify(page);

  return page;
}

async function clicarVerDetalhes(page, espera = 2000) {
  const verDetalhes = page.locator(
    'a[href*="/latest/settings/security_center"][role="link"]'
  ).filter({
    hasText: "Ver detalhes"
  }).first();

  await verDetalhes.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  console.log("[INFO] Ver detalhes encontrado!");

  await verDetalhes.scrollIntoViewIfNeeded();

  if (espera > 0) await aguardar(page, espera);

  const novaAbaPromise = page.context().waitForEvent("page", { timeout: 15000 }).catch(() => null);

  await verDetalhes.click({
    force: true,
    timeout: 15000,
    noWaitAfter: true
  });

  console.log("[SUCESSO] Ver detalhes clicado!");

  const novaAba = await novaAbaPromise;

  if (novaAba && !novaAba.isClosed()) {
    console.log("[INFO] Nova aba detectada!");

    page = novaAba;

    await page.bringToFront();

    page.setDefaultTimeout(CONFIG.timeout);
    page.setDefaultNavigationTimeout(CONFIG.navigationTimeout);
  } else {
    console.log("[INFO] Continuando na página atual...");
  }

  await aguardar(page, 2000);

  console.log("[INFO] URL atual:", page.url());

  return page;
}

async function executarVerificacao(page, cnpjFormatado, pdfPath) {
  console.log("\n==========================================");
  console.log("[ETAPA 18] INÍCIO DA VERIFICAÇÃO");
  console.log("==========================================");

  // ==========================================
  // ETAPA 1 - INFORMAÇÕES DA EMPRESA
  // ==========================================

  console.log("\n[ETAPA 18.1] Procurando Informações da empresa...");

  const botaoInformacoesEmpresa = page.getByRole("link", {
    name: "Informações da empresa",
    exact: true
  }).first();

  await botaoInformacoesEmpresa.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  console.log("[SUCESSO] Informações da empresa encontrado!");

  await botaoInformacoesEmpresa.scrollIntoViewIfNeeded();

  await aguardar(page, 3000);

  await botaoInformacoesEmpresa.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Informações da empresa clicado!");

  await aguardar(page, 3000);

  console.log("[INFO] URL atual:", page.url());

  // ==========================================
  // ETAPA 2 - VER DETALHES
  // ==========================================

  console.log("\n[ETAPA 18.2] Procurando Ver detalhes...");

  page = await clicarVerDetalhes(page, 0);

  // ==========================================
  // ETAPA 3 - INICIAR VERIFICAÇÃO
  // ==========================================

  console.log("\n[ETAPA 18.3] Procurando Iniciar verificação...");

  const iniciarVerificacao = page.getByRole("button", {
    name: "Iniciar verificação",
    exact: true
  }).first();

  await iniciarVerificacao.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  console.log("[INFO] Botão encontrado!");

  await iniciarVerificacao.scrollIntoViewIfNeeded();

  await aguardar(page, 1000);

  console.log("\n[ETAPA 18.4] Clicando em Iniciar verificação...");

  await iniciarVerificacao.click({
    force: true,
    timeout: 15000,
    noWaitAfter: true
  });

  console.log("[SUCESSO] Iniciar verificação clicado!");

  await aguardar(page, 3000);

  console.log("[INFO] URL atual:", page.url());

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  // ==========================================
  // ETAPAS 5 A 18
  // ==========================================

  page = await executarPasso5Ao18(page, cnpjFormatado, async () => pdfPath);

  return page;
}

// ==========================================
// ETAPA 19 - ENVIAR SMS
// ==========================================

async function clicarEnviarSMS(page) {
  console.log("\n==========================================");
  console.log("[ETAPA 19] ENVIAR SMS");
  console.log("==========================================");

  const botaoEnviarSMS = page.locator(
    'div[role="button"][aria-label="Enviar SMS"]'
  ).last();

  await botaoEnviarSMS.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  await botaoEnviarSMS.scrollIntoViewIfNeeded();

  await aguardar(page, 3000);

  await botaoEnviarSMS.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Enviar SMS clicado!");

  await aguardar(page, 2000);
}

// Clica no Cancelar da linha do número virtual. Retorna true se clicou.
async function cancelarNumeroVirtual(virtual, linha) {
  const alvos = [];
  if (linha) alvos.push(linha.locator('button[data-tour="cancel-button"]'));
  alvos.push(virtual.locator('button[data-tour="cancel-button"]'));
  alvos.push(virtual.locator('button').filter({ hasText: /Cancelar/i }));

  for (const alvoBase of alvos) {
    const botao = alvoBase.first();
    const apareceu = await botao
      .waitFor({ state: "visible", timeout: 8000 })
      .then(() => true)
      .catch(() => false);
    if (!apareceu) continue;

    await botao.scrollIntoViewIfNeeded().catch(() => {});
    await botao.click({ force: true, timeout: 15000 }).catch(async () => {
      const caixa = await botao.boundingBox().catch(() => null);
      if (caixa) {
        await virtual.mouse
          .click(caixa.x + caixa.width / 2, caixa.y + caixa.height / 2)
          .catch(() => {});
      }
    });
    await aguardar(virtual, 1200);

    // Pode abrir um dialogo de confirmacao
    const confirmar = virtual
      .locator('div[role="button"], button')
      .filter({ hasText: /^(sim|cancelar n[uú]mero|confirmar|ok)$/i })
      .last();
    if (await confirmar.isVisible().catch(() => false)) {
      await confirmar.click({ force: true, timeout: 10000 }).catch(() => {});
      await aguardar(virtual, 800);
    }

    console.log("[SUCESSO] Cancelar clicado!");
    return true;
  }

  return false;
}

// ==========================================
// ETAPA 20 - AGUARDAR CÓDIGO NO NÚMERO VIRTUAL
// ==========================================

async function aguardarCodigoSMS(paginaVirtual, linha, timeoutMs = 120000) {
  const escopo = linha || paginaVirtual.locator(SELETOR_TBODY_NUMEROS).locator("tr").first();

  const botaoCopiar = escopo.locator(SELETOR_BOTAO_COPIAR_SMS).first();

  console.log("[INFO] Aguardando código SMS por até 2 minutos...");

  const apareceu = await botaoCopiar.waitFor({
    state: "visible",
    timeout: timeoutMs
  }).then(() => true).catch(() => false);

  if (!apareceu) return null;

  console.log("[SUCESSO] Código SMS chegou na linha do número!");

  const spanCodigo = escopo.locator(SELETOR_SPAN_CODIGO_SMS).first();

  let codigo = ((await spanCodigo.innerText().catch(() => "")) || "").replace(/\D/g, "");

  await paginaVirtual.bringToFront().catch(() => {});

  await botaoCopiar.click({ force: true, timeout: 15000 }).catch(() => {});

  await aguardar(paginaVirtual, 400);

  try {
    await paginaVirtual.context()
      .grantPermissions(["clipboard-read", "clipboard-write"])
      .catch(() => {});

    const copiado = ((await paginaVirtual.evaluate(
      () => navigator.clipboard.readText().catch(() => "")
    )) || "").replace(/\D/g, "");

    if (copiado.length >= 4 && copiado.length <= 8 && copiado !== codigo) {
      console.log("[INFO] Código obtido pela área de transferência:", copiado);
      codigo = copiado;
    }
  } catch (e) {
    // ignora, usa o texto do span
  }

  if (!codigo) {
    codigo = ((await spanCodigo.innerText().catch(() => "")) || "").replace(/\D/g, "");
  }

  // O Concluir costuma aparecer depois que o codigo e copiado.
  let botaoConcluir = escopo.locator(SELETOR_BOTAO_CONCLUIR).first();

  let concluirVisivel = await botaoConcluir
    .waitFor({ state: "visible", timeout: 30000 })
    .then(() => true)
    .catch(() => false);

  if (!concluirVisivel) {
    console.log("[WARN] Concluir não apareceu na linha. Tentando pela página...");
    botaoConcluir = paginaVirtual.locator(SELETOR_BOTAO_CONCLUIR).last();

    concluirVisivel = await botaoConcluir
      .waitFor({ state: "visible", timeout: 5000 })
      .then(() => true)
      .catch(() => false);

    if (!concluirVisivel) {
      botaoConcluir = paginaVirtual
        .locator('button')
        .filter({ hasText: /Concluir/i })
        .last();
      concluirVisivel = await botaoConcluir
        .waitFor({ state: "visible", timeout: 5000 })
        .then(() => true)
        .catch(() => false);
    }
  }

  if (concluirVisivel) {
    await botaoConcluir.scrollIntoViewIfNeeded().catch(() => {});
    await botaoConcluir.click({ force: true, timeout: 15000 }).catch(async () => {
      const caixa = await botaoConcluir.boundingBox().catch(() => null);
      if (caixa) {
        await paginaVirtual.mouse
          .click(caixa.x + caixa.width / 2, caixa.y + caixa.height / 2)
          .catch(() => {});
      }
    });
    await aguardar(paginaVirtual, 600);
    console.log("[SUCESSO] Concluir clicado!");
  } else {
    console.log("[WARN] Botão Concluir não encontrado.");
  }

  if (codigo.length >= 4 && codigo.length <= 8) return codigo;

  console.log("[WARN] Não foi possível ler o código. Texto bruto:", await spanCodigo.innerText().catch(() => ""));

  return null;
}

async function tratarCodigoSMS(context, page, paginaVirtual, linha = null) {
  console.log("\n==========================================");
  console.log("[ETAPA 20] AGUARDANDO CÓDIGO SMS");
  console.log("==========================================");

  let virtual = paginaVirtual;
  let linhaAtual = linha;

  if (!virtual || virtual.isClosed()) {
    virtual = await context.newPage();

    virtual.setDefaultTimeout(CONFIG.timeout);
    virtual.setDefaultNavigationTimeout(CONFIG.navigationTimeout);

    console.log("[INFO] Abrindo número virtual...");

    await virtual.goto(CONFIG.numeroVirtualUrl, { waitUntil: "domcontentloaded" });

    await aguardar(virtual, 3000);

    linhaAtual = null;
  }

  await virtual.bringToFront();

  let codigo = await aguardarCodigoSMS(virtual, linhaAtual);

  let tentativaSMS = 1;
  const MAX_TENTATIVAS_SMS = 4;

  // Sem código: cancelar o número, gerar outro, trocar no Facebook e tentar de novo
  while (!codigo && tentativaSMS <= MAX_TENTATIVAS_SMS) {
    tentativaSMS++;
    ESTADO.smsFalhou = true;

    console.log("[INFO] Código não chegou (tentativa " + (tentativaSMS - 1) + "). Cancelando número e reenviando SMS...");

    await virtual.bringToFront().catch(() => {});
    await ativarAba(virtual);

    const cancelou = await cancelarNumeroVirtual(virtual, linhaAtual);

    if (!cancelou) {
      console.log("[INFO] Botão Cancelar não encontrado. URL:", virtual.url());
      await dumpEstado(virtual, "cancelar_nao_encontrado").catch(() => {});
    }

    // Troca o numero no Facebook (gera outro numero virtual) e refaz a verificacao
    try {
      await page.bringToFront();
      await trocarNumeroNoPasso5(page);
      console.log("[SUCESSO] Número trocado no formulário.");
    } catch (e) {
      console.log("[WARN] Falha ao trocar o número: " + e.message);
    }

    await virtual.bringToFront().catch(() => {});
    await ativarAba(virtual);

    // Linha/número novo: escopo volta para a primeira linha da tabela
    linhaAtual = null;
    codigo = await aguardarCodigoSMS(virtual, null, 90000);
  }

  if (!codigo) {
    console.log("[WARN] Código SMS não chegou após " + MAX_TENTATIVAS_SMS + " tentativas.");
    await page.bringToFront().catch(() => {});
    return { page, codigo: null };
  }

  // ==========================================
  // CÓDIGO CHEGOU - PREENCHER
  // ==========================================

  console.log("[SUCESSO] Código recebido:", codigo);

  await page.bringToFront();

  const campoCodigo = page.locator('input[type="text"][maxlength="6"]').last();

  await campoCodigo.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  await campoCodigo.click({ force: true, timeout: 15000 });

  await campoCodigo.fill(codigo);

  console.log("[SUCESSO] Código preenchido!");

  // ==========================================
  // AVANÇAR
  // ==========================================

  await clicarBotaoAvancarGordinho(page, "AVANÇAR APÓS CÓDIGO", 2000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  await aguardar(page, 2000);

  return { page, codigo };
}

// ==========================================
// ETAPA 21 - FECHAR VERIFICAÇÃO
// ==========================================

async function fecharVerificacao(page) {
  console.log("\n==========================================");
  console.log("[ETAPA 21] FECHAR VERIFICAÇÃO");
  console.log("==========================================");

  const clicar = async (alvo) => {
    await alvo.click({ force: true, timeout: 15000 }).catch(async () => {
      const caixa = await alvo.boundingBox().catch(() => null);
      if (caixa) {
        await page.mouse.click(caixa.x + caixa.width / 2, caixa.y + caixa.height / 2).catch(() => {});
      }
    });
  };

  const tentar = async (seletor, nome, timeout) => {
    const alvo = page.locator(seletor).last();

    const apareceu = await alvo
      .waitFor({ state: "visible", timeout })
      .then(() => true)
      .catch(() => false);

    if (!apareceu) return false;

    await aguardar(page, 800);
    await clicar(alvo);
    console.log("[SUCESSO] " + nome + " clicado!");
    await aguardar(page, 2000);
    return true;
  };

  // 1) Botão Fechar + confirmação "Sim, sair"
  if (await tentar('div[role="button"][aria-label="Fechar"]', "Fechar", 30000)) {
    if (await tentar('div[role="button"][aria-label="Sim, sair"]', "Sim, sair", 20000)) {
      await aguardar(page, 3000);
      return true;
    }

    console.log("[WARN] 'Sim, sair' não apareceu.");
    return true;
  }

  // 2) Fallback: Concluir
  console.log("[INFO] Fechar não apareceu. Tentando Concluir...");

  if (await tentar('div[role="button"][aria-label="Concluir"]', "Concluir", 10000)) {
    await aguardar(page, 2000);
    return true;
  }

  // 3) Último recurso: ESC
  console.log("[INFO] Tentando fechar com ESC...");
  await page.keyboard.press("Escape").catch(() => {});
  await aguardar(page, 1500);

  return false;
}

// ==========================================
// LOCALIZAR CAMPO DE TELEFONE (MODAL)
// ==========================================

async function localizarCampoTelefone(page) {
  const modal = page.locator('div[role="dialog"]').last();

  const tentativas = [
    () => modal.getByLabel(/telefone/i).last(),
    () => page.getByLabel(/telefone/i).last(),
    () => modal.locator('input[aria-labelledby][type="text"]').last(),
    () => page.locator('input[aria-labelledby][type="text"]').last()
  ];

  for (const tentativa of tentativas) {
    const elemento = tentativa();

    const apareceu = await elemento.waitFor({
      state: "visible",
      timeout: 8000
    }).then(() => true).catch(() => false);

    if (apareceu) {
      const tipo = await elemento.getAttribute("type").catch(() => "");
      if (tipo === "text") return elemento;
    }
  }

  throw new Error("Campo de telefone não encontrado.");
}

// ==========================================
// DDD POR CIDADE
// ==========================================

function normalizarTexto(texto) {
  return String(texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const DDD_POR_CIDADE = {
  "rio branco": "68",
  "maceio": "82", "arapiraca": "82", "palmeira dos indios": "82",
  "macapa": "96", "santana": "96",
  "manaus": "92", "parintins": "92", "itacoatiara": "92", "manacapuru": "92",
  "salvador": "71", "camacari": "71", "lauro de freitas": "71", "feira de santana": "75",
  "vitoria da conquista": "77", "ilheus": "73", "itabuna": "73", "barreiras": "77",
  "juazeiro": "74", "porto seguro": "73", "eunapolis": "73", "teixeira de freitas": "73",
  "fortaleza": "85", "caucaia": "85", "maracanau": "85", "juazeiro do norte": "88", "sobral": "88",
  "brasilia": "61", "ceilandia": "61", "taguatinga": "61",
  "vitoria": "27", "vila velha": "27", "serra": "27", "cariacica": "27", "guarapari": "27",
  "linhares": "27", "colatina": "27", "cachoeiro de itapemirim": "28",
  "goiania": "62", "aparecida de goiania": "62", "ananapolis": "62", "rio verde": "64",
  "luziania": "61", "aguas lindas de goias": "61", "catalao": "64", "itumbiara": "64", "jatai": "64",
  "sao luis": "98", "imperatriz": "99", "timon": "99", "caxias": "99", "acailandia": "99",
  "cuiaba": "65", "varzea grande": "65", "rondonopolis": "66", "sinop": "66", "barra do garcas": "66",
  "campo grande": "67", "dourados": "67", "tres lagoas": "67", "corumba": "67",
  "belo horizonte": "31", "contagem": "31", "betim": "31", "santa luzia": "31", "sabara": "31",
  "ribeirao das neves": "31", "ipatinga": "31", "sete lagoas": "31", "conselheiro lafaiete": "31",
  "uberlandia": "34", "uberaba": "34", "patos de minas": "34", "araxa": "34",
  "juiz de fora": "32", "barbacena": "32",
  "montes claros": "38", "governador valadares": "33", "teofilo otoni": "33",
  "divinopolis": "37", "pocos de caldas": "35", "pouso alegre": "35", "varginha": "35",
  "lavras": "35", "itajuba": "35",
  "belem": "91", "ananindeua": "91", "castanhal": "91", "abaetetuba": "91", "barcarena": "91",
  "santarem": "93", "altamira": "93", "maraba": "94", "parauapebas": "94",
  "joao pessoa": "83", "campina grande": "83", "santa rita": "83", "patos": "83", "sousa": "83",
  "curitiba": "41", "sao jose dos pinhais": "41", "colombo": "41", "paranagua": "41",
  "araucaria": "41", "pinhais": "41", "campo largo": "41",
  "londrina": "43", "apucarana": "43",
  "maringa": "44", "umuarama": "44",
  "ponta grossa": "42", "guarapuava": "42",
  "cascavel": "45", "foz do iguacu": "45", "toledo": "45",
  "francisco beltrao": "46", "pato branco": "46",
  "recife": "81", "jaboatao dos guararapes": "81", "olinda": "81", "caruaru": "81",
  "paulista": "81", "cabo de santo agostinho": "81", "camaragibe": "81", "vitoria de santo antao": "81",
  "petrolina": "87", "garanhuns": "87",
  "teresina": "86", "parnaiba": "86", "campo maior": "86", "picos": "89", "floriano": "89",
  "rio de janeiro": "21", "sao goncalo": "21", "duque de caxias": "21", "nova iguacu": "21",
  "niteroi": "21", "belford roxo": "21", "sao joao de meriti": "21", "mage": "21",
  "itaborai": "21", "teresopolis": "21", "mesquita": "21", "nilopolis": "21", "marica": "21",
  "campos dos goytacazes": "22", "macae": "22", "cabo frio": "22", "nova friburgo": "22",
  "petropolis": "24", "volta redonda": "24", "angra dos reis": "24", "barra mansa": "24",
  "natal": "84", "mossoro": "84", "parnamirim": "84", "macaiba": "84",
  "sao goncalo do amarante": "84", "ceara mirim": "84", "caico": "84",
  "porto alegre": "51", "canoas": "51", "gravatai": "51", "viamao": "51", "novo hamburgo": "51",
  "sao leopoldo": "51", "alvorada": "51", "sapucaia do sul": "51", "cachoeirinha": "51",
  "santa cruz do sul": "51", "lajeado": "51",
  "caxias do sul": "54", "passo fundo": "54", "bento goncalves": "54", "erechim": "54",
  "pelotas": "53", "rio grande": "53", "bage": "53",
  "santa maria": "55", "uruguaiana": "55", "santana do livramento": "55", "alegrete": "55",
  "santo angelo": "55",
  "porto velho": "69", "ji-parana": "69", "ariquemes": "69", "vilhena": "69", "cacoal": "69",
  "boa vista": "95", "rorainopolis": "95", "caracarai": "95",
  "florianopolis": "48", "sao jose": "48", "criciuma": "48", "palhoca": "48", "tubarao": "48",
  "biguacu": "48",
  "joinville": "47", "blumenau": "47", "itajai": "47", "jaragua do sul": "47",
  "balneario camboriu": "47", "brusque": "47", "camboriu": "47", "navegantes": "47",
  "rio do sul": "47",
  "chapeco": "49", "lages": "49", "concordia": "49", "cacador": "49",
  "aracaju": "79", "nossa senhora do socorro": "79", "lagarto": "79", "itabaiana": "79",
  "sao paulo": "11", "guarulhos": "11", "sao bernardo do campo": "11", "santo andre": "11",
  "osasco": "11", "maua": "11", "mogi das cruzes": "11", "diadema": "11", "jundiai": "11",
  "carapicuiba": "11", "itaquaquecetuba": "11", "suzano": "11", "taboao da serra": "11",
  "barueri": "11", "embu das artes": "11", "cotia": "11", "ferraz de vasconcelos": "11",
  "francisco morato": "11", "itapevi": "11", "santana de parnaiba": "11", "varzea paulista": "11",
  "braganca paulista": "11", "jandira": "11", "poa": "11", "ribeirao pires": "11", "atibaia": "11",
  "salto": "11", "itu": "11",
  "sao jose dos campos": "12", "taubate": "12", "jacarei": "12",
  "santos": "13", "sao vicente": "13", "praia grande": "13", "guaruja": "13", "cubatao": "13",
  "registro": "13",
  "bauru": "14", "marilia": "14", "ourinhos": "14", "botucatu": "14", "avare": "14",
  "sorocaba": "15", "itapetininga": "15", "votorantim": "15",
  "ribeirao preto": "16", "franca": "16", "sao carlos": "16", "araraquara": "16",
  "sao jose do rio preto": "17", "catanduva": "17",
  "presidente prudente": "18", "aracatuba": "18",
  "campinas": "19", "piracicaba": "19", "limeira": "19", "sumare": "19", "indaiatuba": "19",
  "americana": "19", "hortolandia": "19", "rio claro": "19", "santa barbara do oeste": "19",
  "valinhos": "19", "mogi guacu": "19", "leme": "19",
  "palmas": "63", "araguaina": "63", "gurupi": "63", "porto nacional": "63"
};

const DDD_POR_UF = {
  AC: "68", AL: "82", AP: "96", AM: "92", BA: "71", CE: "85", DF: "61", ES: "27",
  GO: "62", MA: "98", MT: "65", MS: "67", MG: "31", PA: "91", PB: "83", PR: "41",
  PE: "81", PI: "86", RJ: "21", RN: "84", RS: "51", RO: "69", RR: "95", SC: "48",
  SP: "11", SE: "79", TO: "63"
};

function obterDDDPorCidade(cidade, uf, textoExtra = "") {
  const alvo = normalizarTexto(cidade);

  if (alvo) {
    if (DDD_POR_CIDADE[alvo]) return DDD_POR_CIDADE[alvo];

    for (const [chave, ddd] of Object.entries(DDD_POR_CIDADE)) {
      if (alvo.includes(chave) || chave.includes(alvo)) return ddd;
    }
  }

  const extra = normalizarTexto(textoExtra);

  if (extra) {
    for (const [chave, ddd] of Object.entries(DDD_POR_CIDADE)) {
      if (new RegExp(`\\b${chave}\\b`).test(extra)) return ddd;
    }
  }

  const ufNormalizada = String(uf || "").trim().toUpperCase();

  if (DDD_POR_UF[ufNormalizada]) return DDD_POR_UF[ufNormalizada];

  return null;
}

async function lerCidadeEUfDoModal(page) {
  const modal = page.locator('div[role="dialog"]').last();
  let cidade = "";
  let uf = "";

  const tentativasCidade = [
    () => modal.getByLabel(/^cidade$/i).last(),
    () => modal.getByLabel(/cidade/i).last()
  ];

  for (const tentativa of tentativasCidade) {
    const elemento = tentativa();
    const apareceu = await elemento.waitFor({ state: "visible", timeout: 8000 })
      .then(() => true).catch(() => false);
    if (apareceu) {
      cidade = (await elemento.inputValue().catch(() => "")) || "";
      if (cidade) break;
    }
  }

  const tentativasUf = [
    () => modal.getByLabel(/^estado$/i).last(),
    () => modal.getByLabel(/\buf\b/i).last(),
    () => modal.getByLabel(/estado|uf/i).last()
  ];

  for (const tentativa of tentativasUf) {
    const elemento = tentativa();
    const apareceu = await elemento.waitFor({ state: "visible", timeout: 5000 })
      .then(() => true).catch(() => false);
    if (apareceu) {
      uf = (await elemento.inputValue().catch(() => "")) || "";
      if (uf) break;
    }
  }

  const textoModal = await modal.innerText().catch(() => "");

  return { cidade, uf, textoModal };
}

async function obterDDDDoFormulario(page) {
  const { cidade, uf, textoModal } = await lerCidadeEUfDoModal(page);

  console.log("[INFO] Cidade lida do formulário:", cidade || "(vazia)", "| UF:", uf || "(vazia)");

  const ddd = obterDDDPorCidade(cidade, uf, textoModal);

  if (!ddd) {
    throw new Error(
      `Não foi possível determinar o DDD para a cidade "${cidade}" / UF "${uf}". ` +
      "Ajuste a tabela DDD_POR_CIDADE ou force CONFIG.ddd."
    );
  }

  console.log("[SUCESSO] DDD identificado pela cidade:", ddd);

  return ddd;
}

// ==========================================
// CONTINUAÇÃO PÓS-ETAPA 18
// ==========================================

// Renova o numero virtual: fecha a verificacao, edita o telefone na BM,
// gera outro numero, salva e reabre a verificacao. Retorna a pagina e o numero novo.
async function renovarNumeroEReexecutar(page, context, cnpjFormatado) {

  console.log("\n==========================================");
  console.log("[ETAPA 22] INFORMAÇÕES DA EMPRESA");
  console.log("==========================================");

  const linkInformacoes = page.getByRole("link", {
    name: "Informações da empresa",
    exact: true
  }).first();

  await linkInformacoes.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  await linkInformacoes.scrollIntoViewIfNeeded();

  await aguardar(page, 3000);

  await linkInformacoes.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Informações da empresa clicado!");

  await aguardar(page, 3000);

  // ==========================================
  // ETAPA 23 - EDITAR
  // ==========================================

  console.log("\n[ETAPA 23] Procurando Editar...");

  const botaoEditar = page.locator(
    `div[role="button"][data-surface*="business-info-edit-business-details"]`,
  ).last();

  await botaoEditar.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  await botaoEditar.scrollIntoViewIfNeeded();

  await aguardar(page, 2000);

  await botaoEditar.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Editar clicado!");

  await aguardar(page, 2000);

  // ==========================================
  // ETAPA 24 - LIMPAR TELEFONE
  // ==========================================

  console.log("\n[ETAPA 24] Limpando campo de telefone...");

  const campoTelefone = await localizarCampoTelefone(page);

  await campoTelefone.scrollIntoViewIfNeeded();

  await campoTelefone.click({
    force: true,
    timeout: 15000
  });

  await campoTelefone.press("Control+A");
  await campoTelefone.press("Backspace");
  await campoTelefone.fill("");

  await aguardar(page, 500);

  console.log("[INFO] Valor após limpeza:", await campoTelefone.inputValue().catch(() => ""));

  // ==========================================
  // ETAPA 24.1 - DESCOBRIR DDD PELA CIDADE
  // ==========================================

  const ddd = await obterDDDDoFormulario(page);

  ESTADO.context = context;
  ESTADO.ddd = ddd;

  // ==========================================
  // ETAPA 25 - GERAR NÚMERO VIRTUAL
  // ==========================================

  const gerado = await gerarNumeroVirtual(context, ddd);

  const numeroCapturado = gerado.numero;
  const paginaVirtual = gerado.pagina;

  ESTADO.paginaVirtual = paginaVirtual;
  ESTADO.numeroAtual = numeroCapturado;
  ESTADO.linhaNumero = gerado.linha;

  // ==========================================
  // ETAPA 26 - PREENCHER NOVO NÚMERO (SEM DDI)
  // ==========================================

  console.log("\n[ETAPA 26] Preenchendo novo número (sem DDI)...");

  const numeroSemDDI = removerDDI(numeroCapturado);

  console.log("[INFO] Número com DDI:", numeroCapturado, "| sem DDI:", numeroSemDDI);

  await page.bringToFront();

  await campoTelefone.click({
    force: true,
    timeout: 15000
  });

  await campoTelefone.pressSequentially(numeroSemDDI, { delay: 80 });

  await aguardar(page, 1000);

  const valorCampo = (await campoTelefone.inputValue().catch(() => "")) || "";

  if (!valorCampo.replace(/\D/g, "").includes(numeroSemDDI)) {
    console.log("[WARN] Campo não confere. Reaplicando por fill. Atual:", valorCampo);
    await campoTelefone.fill(numeroSemDDI).catch(() => {});
    await aguardar(page, 500);
  }

  console.log("[SUCESSO] Número preenchido:", await campoTelefone.inputValue().catch(() => ""));

  // ==========================================
  // ETAPA 27 - SALVAR
  // ==========================================

  console.log("\n[ETAPA 27] Procurando Salvar...");

  const botaoSalvar = page.locator(
    '[data-surface*="settings-modal-primary-button-label"]'
  ).last();

  await botaoSalvar.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  await aguardar(page, 3000);

  await botaoSalvar.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Salvar clicado!");

  await aguardar(page, 3000);

  // ==========================================
  // ETAPA 28 - VER DETALHES
  // ==========================================

  console.log("\n[ETAPA 28] Procurando Ver detalhes...");

  page = await clicarVerDetalhes(page, 2000);

  // ==========================================
  // ETAPA 29 - CONTINUAR
  // ==========================================

  console.log("\n[ETAPA 29] Procurando Continuar...");

  const botaoContinuar = page.getByRole("button", {
    name: "Continuar",
    exact: true
  }).last();

  await botaoContinuar.waitFor({
    state: "visible",
    timeout: CONFIG.timeout
  });

  await aguardar(page, 2000);

  await botaoContinuar.click({
    force: true,
    timeout: 15000
  });

  console.log("[SUCESSO] Continuar clicado!");

  await aguardar(page, 3000);

  // DESAFIO HUMANO / VERIFY (SE APARECER)
  await tratarRecaptchaVerify(page);

  return { page, numero: ESTADO.numeroAtual };
}

async function executarContinuacao(page, context, cnpjFormatado) {

  // ==========================================
  // ETAPA 19 - ENVIAR SMS
  // ==========================================

  await clicarEnviarSMS(page);

  // ==========================================
  // ETAPA 20 - AGUARDAR CÓDIGO OU CANCELAR
  // ==========================================

  const resultadoSMS = await tratarCodigoSMS(
    context,
    page,
    ESTADO.paginaVirtual || null,
    ESTADO.linhaNumero || null
  );

  page = resultadoSMS.page;

  // ==========================================
  // ETAPA 21 - FECHAR / SIM, SAIR
  // ==========================================


  // Só fecha e segue se o código foi recebido e avançado (tratarCodigoSMS já tentou até receber)
  if (!resultadoSMS.codigo) {
    console.log("[WARN] Código SMS não recebido após novas tentativas. Encerrando sem fechar a verificação.");
    return { page, verificacaoFinalizada: false };
  }

  await fecharVerificacao(page);

  const renovacao = await renovarNumeroEReexecutar(page, context, cnpjFormatado);
  page = renovacao.page;

  // ==========================================
  // ETAPAS 5 A 18 NOVAMENTE, COM NOVO PDF
  // ==========================================

  console.log("\n==========================================");
  console.log("[ETAPAS 5 A 18] SEGUNDA PASSAGEM");
  console.log("==========================================");

  page = await executarPasso5Ao18(
    page,
    cnpjFormatado,
    async () => {
      console.log("[INFO] Gerando novo PDF com o número atual: " + ESTADO.numeroAtual);
      return await consultarReceitaFederal(
        context,
        cnpjFormatado,
        formatarTelefone(ESTADO.numeroAtual)
      ).then((r) => r.pdfPath);
    },
    { trocarNumeroNoPasso5: ESTADO.smsFalhou }
  );

  // ==========================================
  // SMS FINAL
  // ==========================================

  console.log("\n==========================================");
  console.log("[ETAPA FINAL] ENVIAR SMS DA SEGUNDA PASSAGEM");
  console.log("==========================================");

  const botaoEnviarSMS2 = page.locator(
    'div[role="button"][aria-label="Enviar SMS"]'
  ).last();

  const apareceuSMS2 = await botaoEnviarSMS2.waitFor({
    state: "visible",
    timeout: 30000
  }).then(() => true).catch(() => false);

  if (!apareceuSMS2) {
    console.log("[INFO] Tela de Enviar SMS não apareceu na segunda passagem.");
    return { page, verificacaoFinalizada: false };
  }

  await botaoEnviarSMS2.scrollIntoViewIfNeeded();

  await aguardar(page, 3000);

  await botaoEnviarSMS2.click({
    force: true,
    timeout: 15000
  });

  let resultadoSMS2 = await tratarCodigoSMS(
    context,
    page,
    ESTADO.paginaVirtual || paginaVirtual,
    ESTADO.linhaNumero || null
  );

  // Sem código: reenviar SMS e tentar de novo até receber (nunca encerrar por falta de código)
  while (!resultadoSMS2.codigo) {
    console.log("[INFO] Código da segunda passagem não chegou. Reenviando SMS e tentando de novo...");
    await aguardar(page, 3000);
    const botaoEnviarSMS2b = page.locator(
      'div[role="button"][aria-label="Enviar SMS"]'
    ).last();
    const apareceu2b = await botaoEnviarSMS2b.waitFor({
      state: "visible",
      timeout: 30000
    }).then(() => true).catch(() => false);
    if (!apareceu2b) {
      console.log("[WARN] Botão Enviar SMS (reenvio) não apareceu. Aguardando e tentando de novo...");
      await aguardar(page, 5000);
      continue;
    }
    await botaoEnviarSMS2b.scrollIntoViewIfNeeded().catch(() => {});
    await aguardar(page, 3000);
    await botaoEnviarSMS2b.click({ force: true, timeout: 15000 }).catch(() => {});
    resultadoSMS2 = await tratarCodigoSMS(
      context,
      page,
      ESTADO.paginaVirtual || paginaVirtual,
      ESTADO.linhaNumero || null
    );
  }

  page = resultadoSMS2.page;

  console.log("[SUCESSO] Código da segunda passagem preenchido: " + resultadoSMS2.codigo);

  // ==========================================
  // ETAPA FINAL.1 - AGUARDAR CONFIRMAÇÃO DA VERIFICAÇÃO
  // ==========================================

  console.log("\n==========================================");
  console.log("[ETAPA FINAL.1] AGUARDANDO CONFIRMAÇÃO DA VERIFICAÇÃO");
  console.log("==========================================");

  const confirmou = await page
    .getByText(/verifica[çc][ãa]o (foi )?(conclu[íi]da|enviada)|documentos? (foi|foram) enviados?|em an[áa]lise/i)
    .last()
    .waitFor({ state: "visible", timeout: 60000 })
    .then(() => true)
    .catch(() => false);

  if (confirmou) {
    console.log("[SUCESSO] Confirmação de envio da verificação detectada!");
  } else {
    console.log("[INFO] Tela de confirmação não apareceu. Seguindo com o fechamento.");
  }

  // ==========================================
  // ETAPA FINAL.2 - FECHAR A VERIFICAÇÃO
  // ==========================================

  const fechou = await fecharVerificacao(page);

  const modalSaiu = await page
    .locator('div[role="dialog"]')
    .last()
    .waitFor({ state: "hidden", timeout: 15000 })
    .then(() => true)
    .catch(() => false);

  if (modalSaiu) {
    console.log("[SUCESSO] Modal de verificação fechado.");
  } else {
    console.log("[WARN] Modal de verificação ainda visível.");
  }

  // ==========================================
  // ETAPA FINAL.3 - LER O STATUS NA CENTRAL DE SEGURANÇA
  // ==========================================

  const statusFinal = await page
    .locator("body")
    .innerText()
    .then((t) => (t.match(/em an[áa]lise|verificad[oa]|verifica[çc][ãa]o (conclu[íi]da|enviada)/i) || [""])[0])
    .catch(() => "");

  if (statusFinal) {
    console.log("[INFO] Status exibido na central de segurança: " + statusFinal);
  }

  return { page, verificacaoFinalizada: fechou && modalSaiu };
}

async function validarToken() {
  const tokenSalvo = carregarTokenSalvo();
  if (tokenSalvo) {
    console.log("[INFO] Token salvo encontrado. Validando...");
    try {
      const v = await validarTokenNaApi(tokenSalvo);
      if (v.ok) {
        console.log("[SUCESSO] Token salvo válido! Iniciando automação...\n");
        return tokenSalvo;
      }
      console.log("[WARN] Token salvo não é mais válido (" + (v.body && (v.body.code || v.body.error) || v.status) + "). Será necessário autenticar novamente.");
      limparTokenLocal();
    } catch (e) {
      console.log("[WARN] Não foi possível validar o token salvo: " + e.message);
      console.log("[INFO] Vou pedir uma nova autenticação.");
    }
  }

  while (true) {
    const readline = require("readline").createInterface({
      input: process.stdin,
      output: process.stdout
    });

    const resposta = await new Promise((res) => readline.question("\n[TOKEN] Digite seu token de acesso (ou pressione ENTER para entrar com Discord): ", res));
    readline.close();

    const entrada = String(resposta || "").trim();

    if (!entrada) {
      try {
        const tokenDiscord = await autenticarComDiscord();
        if (tokenDiscord && tokenDiscord !== "__discord_confirmed__") {
          try {
            const v = await validarTokenNaApi(tokenDiscord);
            if (v.ok) {
              salvarTokenLocal(tokenDiscord);
              console.log("[SUCESSO] Token validado! Iniciando automação...\n");
              return tokenDiscord;
            }
            console.log("[WARN] Login confirmado, mas a validação do token retornou " + v.status + ". Vou usar o token mesmo assim.");
            salvarTokenLocal(tokenDiscord);
            return tokenDiscord;
          } catch (e) {
            console.log("[WARN] Não foi possível validar o token após login: " + e.message + ". Vou usar o token mesmo assim.");
            salvarTokenLocal(tokenDiscord);
            return tokenDiscord;
          }
        }
        console.log("[SUCESSO] Login com Discord confirmado.");
        return tokenDiscord || "__discord_confirmed__";
      } catch (e) {
        console.log("[ERRO] Falha no login com Discord: " + e.message);
        console.log("[INFO] Tente novamente.");
        continue;
      }
    }

    if (entrada.toLowerCase() === "discord") {
      try {
        const tokenDiscord = await autenticarComDiscord();
        if (tokenDiscord && tokenDiscord !== "__discord_confirmed__") {
          try {
            const v = await validarTokenNaApi(tokenDiscord);
            if (v.ok) {
              salvarTokenLocal(tokenDiscord);
              console.log("[SUCESSO] Token validado! Iniciando automação...\n");
              return tokenDiscord;
            }
            console.log("[WARN] Login confirmado, mas a validação retornou " + v.status + ". Vou usar o token mesmo assim.");
            salvarTokenLocal(tokenDiscord);
            return tokenDiscord;
          } catch (e) {
            salvarTokenLocal(tokenDiscord);
            return tokenDiscord;
          }
        }
        console.log("[SUCESSO] Login com Discord confirmado.");
        return tokenDiscord || "__discord_confirmed__";
      } catch (e) {
        console.log("[ERRO] Falha no login com Discord: " + e.message);
        console.log("[INFO] Tente novamente.");
        continue;
      }
    }

    console.log("[INFO] Validando token na API...");

    try {
      const v = await validarTokenNaApi(entrada);

      if (v.ok) {
        salvarTokenLocal(entrada);
        console.log("[SUCESSO] Token válido! Iniciando automação...\n");
        return entrada;
      }

      const code = v.body && (v.body.code || v.body.error || "");
      const msg = v.body && (v.body.error || v.body.message || v.bodyText || "");

      if (v.status === 401 || v.status === 403) {
        console.log("[ERRO] Token inválido ou não autorizado (" + (code || v.status) + "). " + (msg || ""));
        if (String(code).toUpperCase() === "LOGIN_REQUIRED" || /discord/i.test(String(msg))) {
          console.log("[INFO] Esse token precisa de login pelo Discord. Iniciando autenticação...");
          try {
            const tokenDiscord = await autenticarComDiscord();
            if (tokenDiscord && tokenDiscord !== "__discord_confirmed__") {
              salvarTokenLocal(tokenDiscord);
              console.log("[SUCESSO] Login com Discord concluído! Iniciando automação...\n");
              return tokenDiscord;
            }
            console.log("[SUCESSO] Login com Discord confirmado.");
            return tokenDiscord || "__discord_confirmed__";
          } catch (e) {
            console.log("[ERRO] Falha no login com Discord: " + e.message);
          }
        }
        console.log("[INFO] Tente novamente (ou pressione ENTER para entrar com Discord).");
        continue;
      }

      console.log("[ERRO] Falha na validação (Status: " + v.status + "): " + (msg || "Erro desconhecido"));
      console.log("[INFO] Tente novamente.");
      continue;
    } catch (e) {
      console.log("[ERRO] Erro de conexão com a API: " + e.message);
      console.log("[INFO] Tente novamente.");
      continue;
    }
  }
}

// ==========================================

async function lerValorCampo(page, indice) {
  const inputs = page.locator('input[type="text"]:visible');
  if (await inputs.count() <= indice) return "";
  return String(await inputs.nth(indice).inputValue().catch(() => "")).trim();
}

async function clicarBotaoEditarBM(page) {
  const seletoresEditar = [
    'div[role="button"][data-surface*="business-info-edit-business-details"]',
    'div[role="button"]:text-is("Editar")',
    'div[role="button"]:has-text("Editar")',
    'div[role="button"]:text-is("Edit")',
  ];

  for (const sel of seletoresEditar) {
    const candidatos = page.locator(sel);
    const quantidade = await candidatos.count();
    const visiveis = [];
    for (let i = 0; i < quantidade; i++) {
      const c = candidatos.nth(i);
      if (await c.isVisible().catch(() => false)) visiveis.push(c);
    }
    if (visiveis.length > 0) {
      const btn = visiveis[visiveis.length - 1];
      await btn.scrollIntoViewIfNeeded().catch(() => {});
      await btn.click({ force: true, timeout: 15000 }).catch(() => {});
      await aguardar(page, 3000);
      console.log("[SUCESSO] Botão Editar clicado.");
      return true;
    }
  }

  return false;
}

async function main(contextoInjetado, configInjetado) {
  const standalone = !contextoInjetado;
  const config = configInjetado || CONFIG;

  const rodandoPeloLauncher = !!(
    process.env.FACEBOT_CDP_PORT ||
    process.env.FACEBOT_CDP_ENDPOINT ||
    process.env.FACEBOT_SCRIPT_NAME
  );
  const stdinInterativo = !!(process.stdin && process.stdin.isTTY);

  if (standalone && !rodandoPeloLauncher && stdinInterativo && !process.env.FACEBOT_SKIP_TOKEN) {
    await validarToken();
  }

  console.log("=== FLUXO ICONTINUAR: BM DIRETO -> LER CIDADE/ESTADO -> NUMERO VIRTUAL -> TROCAR SO O TELEFONE -> SALVAR -> RECEITA -> WHATSAPP -> VERIFICACAO ===");
  console.log("[INFO] Contexto injetado pelo launcher: " + (contextoInjetado ? "sim" : "nao"));
  console.log("[INFO] stdin TTY: " + String(stdinInterativo));

  let browser = null;
  let context = null;

  const conexao = await conectarCDP(config);

  if (conexao) {
    browser = conexao.browser;
    context = conexao.context;
    console.log("[INFO] Usando o Chrome encontrado em " + conexao.endpoint);
  } else if (contextoInjetado) {
    context = contextoInjetado;
    console.log("[WARN] Nenhum Chrome com CDP respondeu. Usando o contexto injetado pelo launcher.");
  } else {
    console.error("[FATAL] Nenhum Chrome com --remote-debugging-port respondendo em " + CONFIG.cdpEndpoint + ".");
    console.error("[FATAL] Abra o Chrome com o comando do README e rode de novo.");
    if (standalone) process.exit(1);
    throw new Error("CDP indisponivel.");
  }

  ESTADO.context = context;

  // Encontrar a aba do Facebook Business (business_info) ou usar a primeira
  let fbPage = null;
  const paginas = context.pages();
  for (const p of paginas) {
    if (p.url().includes("business_info")) {
      fbPage = p;
      console.log("[INFO] Aba business_info encontrada: " + p.url());
      break;
    }
  }
  if (!fbPage) {
    for (const p of paginas) {
      if (p.url().includes("business.facebook.com")) {
        fbPage = p;
        console.log("[INFO] Aba business.facebook.com encontrada: " + p.url());
        break;
      }
    }
  }
  if (!fbPage) {
    fbPage = paginas[0] || await context.newPage();
    console.log("[INFO] Usando primeira aba disponivel: " + fbPage.url());
  }

  fbPage.setDefaultTimeout(CONFIG.timeout);
  fbPage.setDefaultNavigationTimeout(CONFIG.navigationTimeout);
  fbPage.on("close", () => console.log("[INFO] Page closed"));
  context.on("close", () => console.log("[INFO] Context closed"));

  await ativarAba(fbPage);
  await aguardar(fbPage, 2000);

  let paginaVirtual = null;
  let receitaPage = null;

  try {
    // ===== 1) ABRIR FORMULARIO (clicar Editar se nao estiver aberto) =====
    console.log("\n=== VERIFICANDO SE O FORMULARIO JA ESTA ABERTO ===");
    const inputNomeVisivel = fbPage.locator("input[placeholder*=\"nome comercial\" i]").first();
    const formAberto = await inputNomeVisivel.count() > 0 && await inputNomeVisivel.isVisible().catch(() => false);

    if (!formAberto) {
      console.log("[INFO] Formulario nao esta aberto. Clicando em Editar...");
      const clicou = await clicarBotaoEditarBM(fbPage);
      if (!clicou) {
        throw new Error("Nao foi possivel clicar no botao Editar. Verifique se esta na pagina de Informacoes da empresa.");
      }
      await aguardar(fbPage, 3000);
    } else {
      console.log("[INFO] Formulario ja esta aberto, seguindo sem clicar em Editar.");
    }

    await fbPage.waitForFunction(() => {
      const inputs = document.querySelectorAll("input[type=\"text\"]");
      return Array.from(inputs).some(i => i.offsetParent !== null);
    }, null, { timeout: CONFIG.timeout });

    // ===== 2) MAPEAR CAMPOS =====
    console.log("\n=== MAPEANDO CAMPOS DO FORMULARIO ===");
    const mapa = await mapearCampos(fbPage);

    // ===== 3) LER CNPJ DO CAMPO FISCAL =====
    console.log("\n=== LENDO CNPJ DO FORMULARIO ===");
    const cnpjLido = await lerValorCampo(fbPage, mapa.fiscal);
    const cnpjFormatado = formatarCnpj(cnpjLido);
    const cnpjDigitos = digitosCnpj(cnpjFormatado);
    console.log("[INFO] CNPJ lido: " + cnpjFormatado);
    if (cnpjDigitos.length !== 14) {
      throw new Error("CNPJ invalido no formulario (esperado 14 digitos): " + cnpjFormatado + ". Preencha o CNPJ e rode novamente.");
    }

    // ===== 4) LER CIDADE/ESTADO E OBTER DDD =====
    console.log("\n=== IDENTIFICANDO DDD PELA CIDADE/ESTADO ===");
    let ddd = null;
    try {
      ddd = await obterDDDDoFormulario(fbPage);
    } catch (e) {
      console.log("[WARN] Falha ao ler cidade/estado via modal: " + e.message);
      const cidade = await lerValorCampo(fbPage, mapa.cidade);
      const estado = await lerValorCampo(fbPage, mapa.estado);
      console.log("[INFO] Fallback - Cidade: " + cidade + " | Estado: " + estado);
      ddd = obterDDDPorCidade(cidade, estado, "");
      if (!ddd) throw new Error("Nao foi possivel determinar o DDD. Preencha cidade/estado no formulario.");
      console.log("[SUCESSO] DDD via fallback: " + ddd);
    }

    // ===== 5) GERAR NUMERO VIRTUAL =====
    console.log("\n=== GERANDO NUMERO VIRTUAL ===");
    const resultadoVirtual = await gerarNumeroVirtual(context, ddd);
    const numeroComercial = resultadoVirtual.numero;
    paginaVirtual = resultadoVirtual.pagina;

    ESTADO.ddd = ddd;
    ESTADO.numeroAtual = numeroComercial;
    ESTADO.paginaVirtual = paginaVirtual;
    ESTADO.linhaNumero = resultadoVirtual.linha;
    console.log("[SUCESSO] Numero virtual gerado: " + numeroComercial);

    // ===== 6) VOLTAR PARA BM E TROCAR SO O TELEFONE =====
    console.log("\n=== TROCANDO SO O TELEFONE NO FORMULARIO ===");
    await fbPage.bringToFront();
    await aguardar(fbPage, 700);
    await preencherCampo(fbPage, mapa.telefone, numeroComercial, "Numero Comercial");

    // ===== 7) SALVAR =====
    console.log("\n=== SALVANDO ALTERACOES ===");
    await salvarEmpresa(fbPage);

    try {
      const nomeEmpresa = await lerValorCampo(fbPage, mapa.nome);
      if (nomeEmpresa) salvarEmpresaUsada(nomeEmpresa, cnpjFormatado);
    } catch (e) {
      console.log("[WARN] Nao foi possivel salvar em empresasUsadas.txt: " + e.message);
    }

    // ===== 8) RECEITA FEDERAL (alterar o telefone no comprovante via inspect) =====
    const telefoneReceita = formatarTelefone(numeroComercial, ddd);
    console.log("[INFO] Telefone para o comprovante: " + telefoneReceita);

    const resultadoReceita = await consultarReceitaFederal(context, cnpjFormatado, telefoneReceita);
    receitaPage = resultadoReceita.receitaPage;

    if (!resultadoReceita.pdfPath) {
      throw new Error("PDF do comprovante nao foi gerado; nao e possivel seguir para a verificacao.");
    }

    // ===== 9) VERIFICACAO (pular criacao do WhatsApp; ir direto a Ver detalhes) =====
    await fbPage.bringToFront();
    await ativarAba(fbPage);
    await aguardar(fbPage, 1500);
    console.log("\n=== INICIANDO VERIFICACAO ===");
    console.log("[INFO] CNPJ: " + cnpjFormatado);
    console.log("[INFO] PDF: " + resultadoReceita.pdfPath);

    let verifyPage = fbPage;
    verifyPage = await executarVerificacao(verifyPage, cnpjFormatado, resultadoReceita.pdfPath);
    console.log("\n==========================================");
    console.log("[SUCESSO] FLUXO ICONTINUAR CONCLUIDO!");
    console.log("==========================================");
    console.log("[INFO] AVANÇAR APÓS CÓDIGO clicado. Encerrando o script.");
    console.log("[INFO] Numero comercial: " + numeroComercial);
    console.log("[INFO] DDD utilizado: " + ddd);
    console.log("[INFO] CNPJ consultado: " + cnpjFormatado);
    console.log("[INFO] PDF inicial: " + resultadoReceita.pdfPath);

    await verifyPage.bringToFront().catch(() => {});
    await aguardar(verifyPage, 2000);

    await fecharAbasExtras(context, fbPage);
    paginaVirtual = null;
    receitaPage = null;

  } catch (e) {
    console.error("\n[ERRO] Falha no fluxo: " + e.message);
    console.error(e.stack);
    console.log("[INFO] Chrome mantido aberto para conferencia.");
    throw e;
  }
}

// Exporta para o loader (automation-loader) respeitar a porta CDP informada
// pelo usuário. executarFluxo é o padrão novo; main é o fallback.
async function executarFluxo(opts) {
  // opts: { contexto, config, log, etapa, pausa, cdpPort }
  const contexto = opts && opts.contexto;
  const config = Object.assign({}, (opts && opts.config) || {}, {
    cdpPort: opts && opts.cdpPort,
  });
  return await main(contexto, config);
}

module.exports = { executarFluxo, main };

// Execução standalone: `node src/automacao/criar.js`
if (require.main === module) {
  (async () => {
    // em standalone, tenta validar token se houver TTY
    if (process.stdin && process.stdin.isTTY) await validarToken();
    await main();
  })().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
