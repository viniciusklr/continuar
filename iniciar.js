const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const fetch = require("node-fetch");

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

const SELETOR_TBODY_NUMEROS = 'tbody[data-loc="client/src/pages/StoreCatalog.tsx:838"]';
const SELETOR_SPAN_NUMERO = '[data-tour="activation-number"] span[data-loc="client/src/pages/StoreCatalog.tsx:39"]';
const SELETOR_BOTAO_COPIAR_SMS = '[data-tour="sms-column"] button:has(svg.lucide-copy)';
const SELETOR_SPAN_CODIGO_SMS = '[data-tour="sms-code-received"]';
const SELETOR_BOTAO_CONCLUIR = 'button[data-loc="client/src/pages/StoreCatalog.tsx:1035"]';

// ==========================================
// LIMITE DE NEGÓCIOS
// ==========================================

// Textos comparados sobre innerText normalizado (sem acentos, minúsculo)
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

async function aguardarEnter() {
  console.log("\n>>> Pressione ENTER no terminal para continuar após aplicar o filtro manualmente...");
  const readline = require("readline").createInterface({
    input: process.stdin,
    output: process.stdout
  });
  await new Promise(resolve => readline.question("", () => {
    readline.close();
    resolve();
  }));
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

// ==========================================
// NOMES E E-MAIS MAIS HUMANOS (BR)
// ==========================================

const NOMES_BRASILEIROS = [
  "Ana", "Maria", "José", "João", "Antonio", "Francisco", "Carlos", "Paulo", "Pedro", "Lucas",
  "Luiz", "Marcos", "Gabriel", "Rafael", "Daniel", "Matheus", "Bruno", "Felipe", "Eduardo", "Ricardo",
  "Amanda", "Beatriz", "Camila", "Carolina", "Fernanda", "Juliana", "Larissa", "Mariana", "Patricia", "Vanessa",
  "Gustavo", "Henrique", "Leonardo", "Rafael", "Rodrigo", "Thiago", "Vinicius", "Diego", "Alexandre", "Andre",
  "Isabela", "Leticia", "Natália", "Priscila", "Renata", "Sabrina", "Tatiana", "Adriana", "Claudia", "Monica",
  "Sandra", "Simone", "Viviane", "Aline", "Bianca", "Cristina", "Daniela", "Erica", "Fabiana", "Gabriela"
];

const SOBRENOMES_BRASILEIROS = [
  "Silva", "Santos", "Oliveira", "Souza", "Rodrigues", "Ferreira", "Alves", "Pereira", "Lima", "Gomes",
  "Costa", "Ribeiro", "Martins", "Carvalho", "Almeida", "Lopes", "Soares", "Fernandes", "Vieira", "Barbosa",
  "Rocha", "Dias", "Monteiro", "Mendes", "Nascimento", "Araujo", "Cavalcanti", "Cunha", "Freitas", "Machado",
  "Moreira", "Nunes", "Oliveira", "Pacheco", "Pinto", "Ramos", "Reis", "Sales", "Teixeira", "Vargas",
  "Andrade", "Azevedo", "Borges", "Campos", "Cardoso", "Castro", "Coelho", "Correia", "Cruz", "Farias",
  "Figueiredo", "Fontes", "Franco", "Garcia", "Guimaraes", "Henriques", "Leal", "Lima", "Loureiro", "Maciel",
  "Marques", "Melo", "Miranda", "Moraes", "Moura", "Neves", "Nogueira", "Pacheco", "Paiva", "Peixoto",
  "Queiroz", "Rangel", "Rezende", "Rocha", "Sampaio", "Saraiva", "Serra", "Soares", "Tavares", "Vasconcelos"
];

function gerarNomeHumano() {
  // Formato exigido: nome + espaço + sobrenome (ex.: "Vinicius Lopes")
  const nome = NOMES_BRASILEIROS[Math.floor(Math.random() * NOMES_BRASILEIROS.length)];
  const sobrenome = SOBRENOMES_BRASILEIROS[Math.floor(Math.random() * SOBRENOMES_BRASILEIROS.length)];
  return { primeiro: nome, sobrenome, nomeCompleto: nome + " " + sobrenome };
}

function gerarEmailHumano() {
  // Email simples: 8 chars aleatórios (letras + números) + domínio aleatório
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let base = "";
  for (let i = 0; i < 8; i++) {
    base += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  const dominios = ["gmail.com", "outlook.com", "hotmail.com", "yahoo.com.br"];
  const dominio = dominios[Math.floor(Math.random() * dominios.length)];
  return base + "@" + dominio;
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

async function verificarSiteInstitucional(browser, url, nomeEmpresa) {
console.log("\n--- Verificando site de: " + nomeEmpresa + " ---");
console.log("URL: " + url);

let novaAba = null;
try {
  novaAba = await browser.newPage();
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

async function clicarLocator(loc, nome) {
  await loc.scrollIntoViewIfNeeded().catch(() => {});
  await aguardar(page, 300);
  await loc.click({ force: true, timeout: 15000 }).catch(async () => {
    const box = await loc.boundingBox().catch(() => null);
    if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
  });
  console.log("[SUCESSO] " + nome + " clicado!");
}

// 2.1) Seletor de classes atual (pode ter mudado)
let destino = null;
for (let tentativa = 1; tentativa <= 3; tentativa++) {
  const elementos = page.locator(seletorDestino);
  const quantidade = await elementos.count().catch(() => 0);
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

if (destino) {
  await aguardar(page, 500);
  const boxDestino = await destino.boundingBox().catch(() => null);
  if (boxDestino) {
    await page.mouse.move(boxDestino.x + boxDestino.width / 2, boxDestino.y + boxDestino.height / 2);
    await aguardar(page, 300);
    console.log("[INFO] Executando clique no elemento...");
    await page.mouse.click(boxDestino.x + boxDestino.width / 2, boxDestino.y + boxDestino.height / 2);
    console.log("[INFO] Clique executado!");
    await aguardar(page, 3000);
    return true;
  }
  console.log("[WARN] Elemento do menu sem posição visível. Tentando pelo texto...");
} else {
  console.log("[WARN] Seletor de classes não achou o menu (0 elementos). Tentando pelos textos visíveis...");
}

// 2.2) Fallback por texto: "Todas as ferramentas" -> "Configurações da empresa" (ou nome da empresa atual)
const painel = page.getByText(/painel de controles/i).first();
if (await painel.count().catch(() => 0) > 0 && await painel.isVisible().catch(() => false)) {
  console.log("[INFO] Já está no Painel de controles.");
  return true;
}

const todas = page.getByText(/^todas as ferramentas$/i).first();
if (await todas.count().catch(() => 0) > 0 && await todas.isVisible().catch(() => false)) {
  await clicarLocator(todas, "Todas as ferramentas");
  await aguardar(page, 3000);

  const alvosMenu = [
    page.getByText(/configurações da empresa/i).first(),
    page.getByText(/^empresas?$/i).first(),
    page.getByText(/contas de anúncios/i).first(),
  ];
  for (const alvo of alvosMenu) {
    if (await alvo.count().catch(() => 0) > 0 && await alvo.isVisible().catch(() => false)) {
      await clicarLocator(alvo, "Item do menu (Todas as ferramentas)");
      await aguardar(page, 3000);
      return true;
    }
  }
  console.log("[WARN] 'Todas as ferramentas' abriu, mas nenhum item conhecido foi achado.");
  return true;
}

// 2.3) Fallback controlado: tenta achar o seletor de empresa por aria-label/texto conhecido
// Só clica se o botão parecer o seletor de troca de conta/empresa (aria-label contém "conta" ou "empresa" ou texto exato)
const seletoresSeletor = [
  'div[role="button"][aria-label*="conta" i]',
  'div[role="button"][aria-label*="empresa" i]',
  'div[role="button"][aria-label*="Account" i]',
  'div[role="button"][aria-label*="Business" i]',
  'div[role="button"]:has-text("Trocar de conta")',
  'div[role="button"]:has-text("Mudar conta")',
];

let clicouSeletor = false;
for (const sel of seletoresSeletor) {
  const cand = page.locator(sel).first();
  if (await cand.count().catch(() => 0) > 0 && await cand.isVisible().catch(() => false)) {
    console.log("[INFO] Seletor de conta/empresa localizado por: " + sel);
    await clicarLocator(cand, "Seletor de conta/empresa");
    await aguardar(page, 3000);
    clicouSeletor = true;
    break;
  }
}

if (!clicouSeletor) {
  console.log("[WARN] Nenhum seletor de conta/empresa confiável encontrado. NÃO clicando em botões genéricos.");
  console.log("[WARN] Elemento do menu não localizado por classes nem por textos conhecidos.");
  await dumpEstado(page, "menu_nao_encontrado").catch(() => {});
  return false;
}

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

let btnCriarPortfolio = await aguardarElemento(page, SELETOR_BOTAO_CRIAR_PORTFOLIO, 5000);

if (!btnCriarPortfolio) {
  const porTexto = [
    page.getByText(/criar portfólio/i).first(),
    page.getByText(/criar novo portfólio/i).first(),
    page.getByRole("button", { name: /criar portfólio/i }).first(),
    page.locator('div[role="button"]').filter({ hasText: /criar portfólio/i }).first(),
  ];
  for (const cand of porTexto) {
    if (await cand.count().catch(() => 0) > 0 && await cand.isVisible().catch(() => false)) {
      btnCriarPortfolio = cand;
      console.log("[INFO] Botão Criar portfólio localizado por texto.");
      break;
    }
  }
}

if (btnCriarPortfolio) {
  await btnCriarPortfolio.click({ force: true, timeout: 15000 }).catch(() => {});
  console.log("[INFO] Botão Criar portfólio clicado!");
  await aguardar(page, 3000);
} else {
  // Fallback: se não achou "Criar portfólio", tenta clicar em "Enviar".
  console.log("[WARN] Botão Criar portfólio não apareceu em 5s. Tentando clicar em Enviar...");
  let btnEnviarMenu = null;
  for (const re of [/^enviar$/i, /^continuar$/i, /^criar$/i, /^create$/i]) {
    const el = page.getByText(re).first();
    if (await el.count().catch(() => 0) > 0 && await el.isVisible().catch(() => false)) {
      const clicavel = el.locator('xpath=ancestor::*[@role="button" or self::button][1]').first();
      btnEnviarMenu = (await clicavel.count().catch(() => 0) > 0) ? clicavel : el;
      break;
    }
  }
  if (btnEnviarMenu) {
    await btnEnviarMenu.click({ force: true, timeout: 15000 }).catch(() => {});
    console.log("[INFO] Botão Enviar clicado (fallback).");
    await aguardar(page, 3000);
  } else {
    console.log("[WARN] Botão Enviar também não apareceu. Seguindo para o formulário.");
  }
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

console.log("\n[INFO] Acessando Facebook Business Settings...");
await fbPage.goto(CONFIG.urlBusinessSettings, { waitUntil: "domcontentloaded", timeout: 60000 });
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
let menuOk = false;
try {
  menuOk = await abrirMenuTrocaConta(fbPage);
} catch (e) {
  console.log("[WARN] Falha na ETAPA 2 (" + e.message + "). Seguindo direto para a ETAPA 4.");
}

// ETAPA 3 - criar portfólio + criação manual (opcional, só se o menu foi encontrado)
if (menuOk) {
  await abrirCriacaoPortfolio(fbPage);
} else {
  console.log("[WARN] Menu não encontrado em 3 tentativas. Pulando direto para a ETAPA 4.");
}

// ETAPA 4 - formulário de criação
console.log("\n[ETAPA 4] Preenchendo formulário...");
await aguardar(fbPage, 3000);

// Se o modal de criação não abriu, loga o estado da tela (ajuda a diagnosticar ETAPA 2/3).
try {
  const temModal = await modalCriacaoAberto(fbPage).catch(() => false);
  if (!temModal) {
    console.log("[WARN] Modal de criação não parece aberto (input Jasper não visível). Logando textos da tela...");
    await dumpEstado(fbPage, "etapa4_sem_modal").catch(() => {});
  }
} catch (e) { /* segue */ }

const nomeLimpo = limparNomeEmpresa(empresa.nomeEmpresa);

// Só o e-mail aleatório é usado (nome/sobrenome da pessoa são pulados)
const emailAleatorio = gerarEmailHumano();

async function preencherPorRotulo(rotulos, valor, nomeCampo) {
  const opcoes = [];
  for (const r of rotulos) {
    opcoes.push(fbPage.getByLabel(new RegExp(r, "i")).first());
    opcoes.push(fbPage.getByPlaceholder(new RegExp(r, "i"), { exact: false }).first());
  }

  // Fallback: input associado ao rótulo visível — limpa e substitui mesmo se já vier preenchido
  for (let i = 0; i < opcoes.length; i++) {
    const opcao = opcoes[i];
    try {
      const qtd = await opcao.count().catch(() => 0);
      if (qtd > 0 && await opcao.isVisible().catch(() => false)) {
        const box = await opcao.boundingBox().catch(() => null);
        const antes = (await opcao.inputValue().catch(() => "")).trim();
        await opcao.scrollIntoViewIfNeeded().catch(() => {});
        await opcao.click({ force: true, timeout: 15000 }).catch(() => {});
        await aguardar(fbPage, 300);
        await opcao.fill("").catch(() => {});
        await opcao.fill(valor).catch(async () => {
          await opcao.type(valor, { delay: 40 }).catch(() => {});
        });
        const depois = (await opcao.inputValue().catch(() => "")).trim();
        console.log("[INFO] " + nomeCampo + " preenchido: '" + antes + "' -> '" + depois + "'" + (box ? " (x=" + Math.round(box.x) + ",y=" + Math.round(box.y) + ")" : ""));
        if (depois !== valor) {
          console.log("[WARN] Conferência do campo " + nomeCampo + " difere (esperado: " + valor + ")");
          continue;
        }
        await aguardar(fbPage, 500);
        return true;
      }
    } catch (e) {
      console.log("[WARN] Falha ao preencher " + nomeCampo + " por rótulo: " + e.message);
    }
  }

  // Fallback via JS: procura o rótulo e pega o input do mesmo container
  try {
    const marcado = await fbPage.evaluate((padroes) => {
      const norm = (t) => (t || "").replace(/\s+/g, " ").trim().toLowerCase();
      const alvos = padroes.map((p) => norm(p));
      const elementos = Array.from(document.querySelectorAll("label, span, div"));
      for (const el of elementos) {
        const texto = norm(el.innerText || el.textContent || "");
        if (!alvos.some((a) => texto === a || texto.startsWith(a))) continue;
        let escopo = el;
        for (let nivel = 0; nivel < 6 && escopo; nivel++) {
          const inp = escopo.querySelector ? escopo.querySelector("input") : null;
          if (inp && inp.offsetParent !== null) {
            inp.setAttribute("data-facebot-alvo", "1");
            return true;
          }
          escopo = escopo.parentElement;
        }
      }
      return false;
    }, rotulos);

    if (marcado) {
      const alvo = fbPage.locator('[data-facebot-alvo="1"]').first();
      await alvo.fill(valor);
      console.log("[INFO] " + nomeCampo + " preenchido (via rótulo/JS): " + valor);
      await fbPage.evaluate(() => document.querySelector('[data-facebot-alvo="1"]')?.removeAttribute("data-facebot-alvo")).catch(() => {});
      await aguardar(fbPage, 500);
      return true;
    }
  } catch (e) {
    console.log("[WARN] Fallback JS de " + nomeCampo + " falhou: " + e.message);
  }

  console.log("[WARN] Campo não localizado: " + nomeCampo + " (rotulos: " + rotulos.join(", ") + ")");
  return false;
}


// 4.1) Nome da empresa (mantém o seletor atual e cai para o rótulo)
const inputNome = fbPage.locator('input[placeholder="Jasper\'s Market"]:visible').first();
let nomeOk = false;
if (await inputNome.count().catch(() => 0) > 0 && await inputNome.isVisible().catch(() => false)) {
  await inputNome.fill(nomeLimpo);
  console.log("[INFO] 1. Nome preenchido: " + nomeLimpo);
  nomeOk = true;
} else {
  nomeOk = await preencherPorRotulo(["nome da empresa", "nome do portfólio", "nome comercial", "nome"], nomeLimpo, "1. Nome");
}
if (!nomeOk) throw new Error("Campo de nome da empresa não encontrado na ETAPA 4.");

await aguardar(fbPage, 800);

// 4.2) "Seu nome" / sobrenome: só preenche quando o menu foi encontrado (fluxo normal).
// Se o menu falhou em 3 tentativas e pulou direto para a ETAPA 4, pula essa parte.
if (menuOk) {
  const pessoaAleatoria = gerarNomeHumano();
  const nomePessoaOk = await preencherPorRotulo(
    ["seu nome", "your name", "nome completo", "nome e sobrenome", "insira seu nome e sobrenome"],
    pessoaAleatoria.nomeCompleto,
    "2. Seu nome"
  );
  if (!nomePessoaOk) console.log("[INFO] Campo 'Seu nome' não apareceu. Seguindo sem preencher.");
} else {
  console.log("[INFO] Menu não encontrado (3 tentativas). Pulando o preenchimento de nome/sobrenome.");
}

// 4.4) E-mail aleatório (campo de e-mail — o que faltava preencher)
const emailOk = await preencherPorRotulo(["e-mail", "email", "endereço de e-mail"], emailAleatorio, "4. E-mail");
if (!emailOk) {
  console.log("[WARN] E-mail não localizado por rótulo. Tentando último input de texto visível...");
  try {
    const inputsTexto = fbPage.locator('input[type="text"]:visible');
    const totalTexto = await inputsTexto.count().catch(() => 0);
    if (totalTexto > 0) {
      await inputsTexto.nth(totalTexto - 1).fill(emailAleatorio);
      console.log("[INFO] 4. E-mail preenchido (último input): " + emailAleatorio);
    }
  } catch (e) {
    console.log("[WARN] Fallback do e-mail falhou: " + e.message);
  }
}

// 4.5) Fallback final por índice (garante os 4 campos se algo ainda faltar)
try {
  const inputsVisiveis = await fbPage.locator('input[type="text"]:visible').all();
  if (inputsVisiveis.length >= 4) {
    const valores = await Promise.all(inputsVisiveis.map(async (inp) => {
      const v = await inp.inputValue().catch(() => "");
      return (v || "").replace(/s+/g, " ").trim().toLowerCase();
    }));

    // Acha o input do nome: compara normalizado; se não achar, usa o placeholder Jasper.
    let idxNome = valores.indexOf(nomeLimpo.replace(/s+/g, " ").trim().toLowerCase());
    if (idxNome < 0) {
      for (let i = 0; i < inputsVisiveis.length; i++) {
        const ph = await inputsVisiveis[i].getAttribute("placeholder").catch(() => "");
        if ((ph || "").includes("Jasper")) { idxNome = i; break; }
      }
    }

    if (idxNome >= 0 && idxNome + 3 < inputsVisiveis.length) {
      if (menuOk) {
        // Fluxo normal: preenche nome + sobrenome e garante o e-mail (igual ao criar.js).
        const pessoaFallback = gerarNomeHumano();
        await inputsVisiveis[idxNome + 1].fill(pessoaFallback.primeiro).catch(() => {});
        await inputsVisiveis[idxNome + 2].fill(pessoaFallback.sobrenome).catch(() => {});
        await inputsVisiveis[idxNome + 3].fill(emailAleatorio).catch(() => {});
        console.log("[INFO] Fallback por índice aplicado: nome '" + pessoaFallback.primeiro + "', sobrenome '" + pessoaFallback.sobrenome + "', e-mail '" + emailAleatorio + "'.");
      } else {
        // Menu não encontrado: pula nome/sobrenome da pessoa — só garante o e-mail.
        if (!valores[idxNome + 3]) await inputsVisiveis[idxNome + 3].fill(emailAleatorio).catch(() => {});
        console.log("[INFO] Fallback por índice aplicado (apenas e-mail, se estava vazio).");
      }
    } else {
      console.log("[WARN] Fallback por índice: input do nome não localizado (idxNome=" + idxNome + ", total=" + inputsVisiveis.length + ").");
    }
  }
} catch (e) {
  console.log("[WARN] Fallback por índice da ETAPA 4 falhou: " + e.message);
}

await aguardar(fbPage, 2000);

// ETAPA 5 - clicar em "Enviar" e capturar o ID criado
console.log("\n[ETAPA 5] Aguardando botão Enviar...");

async function rotuloVisivel(el) {
  const txt = await el.innerText().catch(() => "");
  return (txt || "").replace(/\s+/g, " ").trim();
}

async function localizarBotaoEnviar() {
  // 1) Botão exato informado: div[role=button][aria-busy=false] com texto "Enviar"
  const porSeletor = fbPage.locator(
    'div[role="button"][aria-busy="false"]:has-text("Enviar")'
  );
  const qtdSeletor = await porSeletor.count().catch(() => 0);
  for (let i = qtdSeletor - 1; i >= 0; i--) {
    const cand = porSeletor.nth(i);
    if (await cand.isVisible().catch(() => false)) {
      console.log("[INFO] Botão Enviar localizado por seletor (aria-busy=false + Enviar).");
      return cand;
    }
  }

  // 2) Texto "Enviar" sobe para o ancestral clicável (o div role=button do HTML colado)
  const porTexto = fbPage.getByText(/^Enviar$/i).first();
  if (await porTexto.count().catch(() => 0) > 0 && await porTexto.isVisible().catch(() => false)) {
    const clicavel = porTexto.locator('xpath=ancestor::*[@role="button"][1]').first();
    if (await clicavel.count().catch(() => 0) > 0 && await clicavel.isVisible().catch(() => false)) {
      console.log("[INFO] Botão Enviar localizado pelo texto.");
      return clicavel;
    }
  }

  // 3) Varredura de botões visíveis cujo texto exato é "Enviar"
  const botoes = fbPage.locator('div[role="button"]:visible, button:visible');
  const quantidade = await botoes.count().catch(() => 0);
  for (let i = 0; i < quantidade; i++) {
    const candidato = botoes.nth(i);
    const texto = await rotuloVisivel(candidato);
    if (/^enviar$/i.test(texto)) return candidato;
  }

  // 4) Fallbacks conhecidos de criação (só se o "Enviar" não existir)
  let btn = await aguardarElemento(
    fbPage,
    'div[role="button"][data-surface*="business_portfolio_creation_modal_create_button"]',
    2000
  );
  if (btn) {
    console.log("[INFO] Botão localizado pelo data-surface de criação.");
    return btn;
  }
  const rotulosCriar = [/^criar portfólio$/i, /^criar conta$/i, /^criar$/i, /^create$/i];
  for (const re of rotulosCriar) {
    const porTextoCriar = fbPage.getByText(re).first();
    if (await porTextoCriar.count().catch(() => 0) > 0 && await porTextoCriar.isVisible().catch(() => false)) {
      const clicavel = porTextoCriar.locator('xpath=ancestor::*[@role="button" or self::button][1]').first();
      if (await clicavel.count().catch(() => 0) > 0) {
        console.log("[INFO] Botão de criar localizado pelo texto: " + re);
        return clicavel;
      }
      return porTextoCriar;
    }
  }

  return null;
}

let btnEnviar = null;
const limiteBtn = Date.now() + 60000;
while (Date.now() < limiteBtn && !btnEnviar) {
  btnEnviar = await localizarBotaoEnviar();
  if (!btnEnviar) await aguardar(fbPage, 1000);
}

if (!btnEnviar) {
  // Último fallback: procura o texto "Enviar"/"Criar" em QUALQUER elemento visível
  // (mesmo desabilitado), para tentar clicar de qualquer forma.
  console.log("[WARN] Botão Enviar não localizado pelos seletores. Procurando texto na tela...");
  const textosFallback = [/^enviar$/i, /^criar$/i, /^create$/i, /^submit$/i];
  for (const re of textosFallback) {
    const el = fbPage.getByText(re).first();
    if (await el.count().catch(() => 0) > 0 && await el.isVisible().catch(() => false)) {
      const clicavel = el.locator('xpath=ancestor::*[@role="button" or self::button][1]').first();
      if (await clicavel.count().catch(() => 0) > 0) { btnEnviar = clicavel; break; }
      btnEnviar = el;
      break;
    }
  }
}

if (!btnEnviar) {
  await dumpEstado(fbPage, "sem_botao_enviar").catch(() => {});
  throw new Error("Botão Enviar de criar o portfólio não encontrado.");
}

// O Enviar usa aria-busy=false quando está pronto; espera habilitar sem clicar em outro botão.
const habilitou = await esperarElementoHabilitado(btnEnviar, 30000).catch(() => false);
if (!habilitou) console.log("[WARN] Botão Enviar ainda parece desabilitado. Tentando clicar mesmo assim...");

// Instala o monitoramento ANTES do clique no Enviar.
let idPortfolioCriado = null;
let criacaoRespostaRecebida = false;

const aoReceberResposta = async (response) => {
  try {
    const request = response.request();
    const url = response.url();
    const friendlyName = (request.headers()["x-fb-friendly-name"] || "") + "";
    const corpoReq = request.postData() || "";

    // Mesma lógica do criar.js: só a mutation GraphQL de criação do portfólio.
    const ehGraphQL = url.includes("/api/graphql/");
    const ehMutationCriacao =
      ehGraphQL &&
      (friendlyName.includes("useBusinessCreationMutation") ||
        friendlyName.includes("BusinessCreation") ||
        friendlyName.includes("CreateBusiness") ||
        friendlyName.includes("create_business") ||
        corpoReq.includes("bizkit_create_business") ||
        corpoReq.includes("useBusinessCreationMutation"));
    const ehCreateAccount = !ehGraphQL && url.includes("business/create_account/");
    if (!ehMutationCriacao && !ehCreateAccount) return;

    console.log("[INFO] Requisição de criação detectada: " + friendlyName + " (status " + response.status() + ")");
    criacaoRespostaRecebida = true;

    // 1) Corpo JSON da resposta primeiro (mesma fonte do criar.js: data.bizkit_create_business.id)
    let dados = null;
    try { dados = await response.json().catch(() => null); } catch (e) {}

    if (dados) {
      const idBizkit = dados?.data?.bizkit_create_business?.id;
      if (idBizkit) {
        idPortfolioCriado = String(idBizkit);
        console.log("[SUCESSO] ID capturado do GraphQL (bizkit_create_business.id): " + idPortfolioCriado);
        return;
      }

      const acharId = (obj) => {
        if (!obj || typeof obj !== "object") return null;
        if (obj.bizkit_create_business && obj.bizkit_create_business.id) return String(obj.bizkit_create_business.id);
        if (obj.business && obj.business.id) return String(obj.business.id);
        if (obj.payload && typeof obj.payload === "string") {
          const mPayload = obj.payload.match(/[?&]business_id=(\d{8,})/);
          if (mPayload) return mPayload[1];
        }
        for (const v of Object.values(obj)) {
          const achado = acharId(v);
          if (achado) return achado;
        }
        return null;
      };
      idPortfolioCriado = acharId(dados.data || dados);
      if (idPortfolioCriado) {
        console.log("[SUCESSO] ID capturado da resposta JSON: " + idPortfolioCriado);
        return;
      }
    }

    // 2) URL da requisição (ex.: create_account/?business_id=...) só se o JSON não tiver o ID
    const mUrl = url.match(/[?&]business_id=(\d{8,})/);
    if (mUrl) {
      idPortfolioCriado = mUrl[1];
      console.log("[SUCESSO] ID capturado da URL: " + idPortfolioCriado);
      return;
    }

    // 3) Texto bruto (ex.: create_account com payload textual)
    try {
      const textoResp = await response.text().catch(() => "");
      if (textoResp) {
        const mPayload = textoResp.match(/business_id=(\d{8,})/);
        if (mPayload) {
          idPortfolioCriado = mPayload[1];
          console.log("[SUCESSO] ID capturado do texto da resposta (payload): " + idPortfolioCriado);
          return;
        }
      }
    } catch (e) {}

    console.log("[WARN] Resposta recebida, mas o business_id não foi encontrado. URL: " + url);
  } catch (e) {
    console.log("[WARN] Erro ao processar resposta da criação: " + e.message);
  }
};
fbPage.on("response", aoReceberResposta);
const pararMonitoramento = () => {
  try { fbPage.off("response", aoReceberResposta); } catch (e) {}
};

console.log("[INFO] Clicando no botão Enviar...");
await clicarForcado(fbPage, btnEnviar).catch(async () => {
  await btnEnviar.click({ force: true, timeout: 15000 }).catch(() => {});
});
console.log("[INFO] Botão Enviar acionado! Aguardando a requisição da conta criada...");

// ==========================================
// ESPERAR A REQUISIÇÃO DA CONTA CRIADA (pega o ID)
// ==========================================

const janelaLimite = Date.now() + TEMPO_DETECCAO_LIMITE;
let ultimoAviso = 0;

while (Date.now() < janelaLimite) {
  if (idPortfolioCriado) break;

  if (await limiteNegociosVisivel(fbPage)) {
    console.log("\n[LIMITE] Texto detectado: \"Limite atingido para o número de negócios\"");
    console.log("[LIMITE] Você atingiu o limite do número de negócios que pode criar no momento.");
    pararMonitoramento();
    return { fbPage, idPortfolioCriado: null, limiteAtingido: true };
  }

  if (Date.now() - ultimoAviso > 10000) {
    ultimoAviso = Date.now();
    console.log("[INFO] Aguardando resposta da criação (ID ainda não capturado)...");
  }

  await aguardar(fbPage, 500);
}

pararMonitoramento();

if (!idPortfolioCriado) {
  if (await limiteNegociosVisivel(fbPage)) {
    console.log("\n[LIMITE] Texto detectado: \"Limite atingido para o número de negócios\"");
    return { fbPage, idPortfolioCriado: null, limiteAtingido: true };
  }

  // Último recurso: ID na URL da página (após a criação ela costuma carregar business_id/global_scope_id)
  try {
    const m = fbPage.url().match(/[?&]business_id=(\d{8,})/);
    const m2 = fbPage.url().match(/[?&]global_scope_id=(\d{8,})/);
    if (m || m2) {
      idPortfolioCriado = (m || m2)[1];
      console.log("[WARN] ID do GraphQL não capturado. Usando ID da URL como último recurso: " + idPortfolioCriado);
    }
  } catch (e) {}

  if (!idPortfolioCriado && criacaoRespostaRecebida) {
    throw new Error("Requisição da conta criada respondeu, mas o ID do portfólio não foi encontrado no JSON.");
  }
  if (!idPortfolioCriado) {
    throw new Error("ID do portfólio não encontrado (nenhuma requisição de criação com ID dentro do tempo esperado).");
  }
}

console.log("[SUCESSO] ID DO PORTFÓLIO CRIADO: " + idPortfolioCriado);
await aguardar(fbPage, 5000);

// ETAPA 6 - redirecionar direto para business_info com o ID do portfólio criado
// (sem fechar o modal antes: a navegação já sai da página de criação)
const urlBusinessInfo = "https://business.facebook.com/latest/settings/business_info?business_id=" + idPortfolioCriado;
console.log("[ETAPA 6] Abrindo: " + urlBusinessInfo);
try {
  await fbPage.goto(urlBusinessInfo, { waitUntil: "domcontentloaded", timeout: 60000 });
  await aguardar(fbPage, 5000);
  console.log("[INFO] URL atual:", fbPage.url());
  if (!fbPage.url().includes("business_info")) {
    console.log("[WARN] URL confirmada não contém business_info. Tentando de novo...");
    await fbPage.goto(urlBusinessInfo, { waitUntil: "domcontentloaded", timeout: 60000 });
    await aguardar(fbPage, 5000);
    console.log("[INFO] URL atual:", fbPage.url());
  }
} catch (e) {
  console.log("[WARN] Falha ao abrir business_info com o ID criado: " + e.message);
  // Nao interrompe o fluxo: abrirEdicaoInformacoesEmpresa tambem redireciona com o ID.
}

return { fbPage, idPortfolioCriado, limiteAtingido: false };
}

// ==========================================
// INFORMAÇÕES DA EMPRESA (URL DIRETA)
// ==========================================

function urlInformacoesEmpresa(idPortfolioCriado) {
  // Link exato informado: https://business.facebook.com/latest/settings/business_info?business_id=<ID>
  return "https://business.facebook.com/latest/settings/business_info?business_id=" + idPortfolioCriado;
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

if (businessId !== idPortfolioCriado) {
  console.log("[AVISO] business_id da URL diferente do ID criado (" + businessId + " vs " + idPortfolioCriado + "). Redirecionando para business_info...");
  const urlPortfolio = "https://business.facebook.com/latest/settings/business_info?business_id=" + idPortfolioCriado;
  await fbPage.goto(urlPortfolio, { waitUntil: "domcontentloaded", timeout: 60000 });
  await aguardar(fbPage, 5000);
} else {
  console.log("[SUCESSO] business_id da URL corresponde ao portfólio criado!");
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

// Confere se o formulário abriu de verdade; se não, tenta clique forçado
const formularioAbriu = async () =>
  (await fbPage.locator('input[placeholder*="nome comercial" i]').first().isVisible().catch(() => false)) ||
  (await fbPage.locator('div[role="combobox"]:visible').count().catch(() => 0)) > 0;

if (!(await formularioAbriu())) {
  console.log("[WARN] Formulário não abriu após o clique. Tentando clique forçado...");
  await clicarForcado(fbPage, btnEditar);
  await aguardar(fbPage, 3000);
  if (await formularioAbriu()) {
    console.log("[SUCESSO] Formulário aberto com clique forçado.");
  } else {
    console.log("[WARN] Formulário ainda não apareceu. Seguindo mesmo assim...");
  }
}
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

// Localiza o dropdown de país com várias estratégias
async function localizarDropdownPais() {
  const estrategias = [
    () => page.locator('div[role="combobox"][aria-invalid="true"]').last(),
    () => page.locator('div[role="combobox"]').filter({ hasText: /pa[íi]s|country|Brasil/i }).last(),
    () => page.getByLabel(/pa[íi]s|country/i).last(),
    () => page.locator('div[role="combobox"]:visible').last(),
  ];
  for (const t of estrategias) {
    const cand = t();
    if (await cand.count().catch(() => 0) > 0 && await cand.isVisible().catch(() => false)) return cand;
  }
  return null;
}

const dropdownPais = await localizarDropdownPais();
if (!dropdownPais) throw new Error("Dropdown de país não encontrado no formulário.");
console.log("[INFO] Dropdown de país localizado.");

const campoPaisHandle = await dropdownPais.elementHandle();
await clicarForcado(page, dropdownPais);
await aguardar(page, 1500);

const listaId = await campoPaisHandle.getAttribute("aria-owns");
console.log("[DEBUG] aria-owns do dropdown:", listaId);
if (!listaId) {
  await clicarForcado(page, dropdownPais);
  await aguardar(page, 1500);
  const listaId2 = await campoPaisHandle.getAttribute("aria-owns");
  console.log("[DEBUG] aria-owns segunda tentativa:", listaId2);
}
const listaIdFinal = await campoPaisHandle.getAttribute("aria-owns").catch(() => null);

// Lista: por aria-owns ou, se vazio, o listbox visível
let lista;
if (listaIdFinal) {
  lista = page.locator("#" + listaIdFinal);
} else {
  console.log("[WARN] aria-owns vazio. Usando [role=listbox] visível...");
  lista = page.locator('[role="listbox"]:visible').last();
}
await lista.waitFor({ state: "visible", timeout: 15000 });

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

if (encontrado) {
  await opcaoBrasil.click({ force: true }).catch(async () => {
    await opcaoBrasil.click().catch(() => {});
  });
  await aguardar(page, 1200);
  await campoPaisHandle.dispose().catch(() => {});
  console.log("[SUCESSO] Brasil selecionado!");
} else {
  // Fallback 1: digita "Brasil" para filtrar a lista
  console.log("[WARN] Brasil não visível após scroll. Tentando digitar para filtrar...");
  await dropdownPais.click({ force: true }).catch(() => {});
  await aguardar(page, 500);
  await page.keyboard.type("Brasil", { delay: 60 }).catch(() => {});
  await aguardar(page, 1000);

  const opcaoFiltrada = page
    .locator('[role="option"]')
    .filter({ hasText: /Brasil/i })
    .first();

  let clicou = false;
  if (await opcaoFiltrada.count().catch(() => 0) > 0 && await opcaoFiltrada.isVisible().catch(() => false)) {
    await opcaoFiltrada.click({ force: true }).catch(() => {});
    clicou = true;
  }

  // Fallback 2: teclado (seta + Enter) na primeira opção da lista
  if (!clicou) {
    console.log("[WARN] Opção filtrada não apareceu. Tentando teclado (ArrowDown + Enter)...");
    await page.keyboard.press("ArrowDown").catch(() => {});
    await aguardar(page, 300);
    await page.keyboard.press("Enter").catch(() => {});
    clicou = true;
  }

  await aguardar(page, 1200);
  await campoPaisHandle.dispose().catch(() => {});
  console.log("[SUCESSO] Brasil selecionado via fallback!");
}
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

console.log("[INFO] Abrindo número virtual...");
await paginaVirtual.goto(CONFIG.numeroVirtualUrl, { waitUntil: "domcontentloaded" });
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
estrategiasDDD = [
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

const primeiroNumero = paginaVirtual
  .locator(seletorLinhas)
  .first()
  .locator('[data-tour="activation-number"] > div > span')
  .first();

await primeiroNumero.waitFor({ state: "visible", timeout: CONFIG.timeout });

const numeroGerado = (await primeiroNumero.innerText()).replace(/\D/g, "");
if (!numeroGerado) throw new Error("Número não identificado na primeira linha.");

const linha = paginaVirtual
  .locator(seletorLinhas)
  .filter({ hasText: numeroGerado })
  .first();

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

async function clicarConsultarAteSumir(page) {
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
  console.log("Botão não apareceu. Pressione Enter após resolver manualmente...");
  const readline = require("readline").createInterface({input: process.stdin,output: process.stdout}); await new Promise(resolve => readline.question("", () => {readline.close();resolve();}));
} else if (!(await esperarBotaoHabilitado(page, btnInicial))) {
  console.log("Botão não habilitou. Pressione Enter após resolver manualmente...");
  const readline = require("readline").createInterface({input: process.stdin,output: process.stdout}); await new Promise(resolve => readline.question("", () => {readline.close();resolve();}));
}

for (let rodada = 1; rodada <= MAX_RODADAS_CLIQUE; rodada++) {
  const btn = await localizarBotaoConsultar(page);

  if (!btn) {
    console.log("[INFO] Botão Consultar não está mais na página. Seguindo o fluxo.");
    return true;
  }

  const habilitado = await esperarBotaoHabilitado(page, btn);

  if (!habilitado) {
    const aindaExiste = await localizarBotaoConsultar(page);
    if (!aindaExiste) {
      console.log("[INFO] Botão desapareceu durante a espera. Seguindo o fluxo.");
      return true;
    }
    console.log("[WARN] Botão não habilitou nesta rodada. Nova tentativa...");
    continue;
  }

  console.log("[INFO] Clicando no botão Consultar (rodada " + rodada + ")...");
  await clicarNoBotao(page, btn);
  await aguardar(page, 3000);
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
  console.log("[INFO] Acessando Receita Federal...");
  await receitaPage.goto(CONFIG.urlReceita, {
    waitUntil: "domcontentloaded",
    timeout: CONFIG.navigationTimeout,
  });
  await aguardar(receitaPage, 3000);

  await preencherCNPJ(receitaPage, cnpjFormatado);

  await clicarConsultarAteSumir(receitaPage);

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
  throw new Error("Nenhum radio encontrado na etapa de documento.");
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
  throw new Error("Radio \"Sim\" do documento não encontrado.");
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

while (Date.now() - inicio < 20000) {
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
    if (/^\d{10,13}$/.test(valor.replace(/\D/g, ""))) {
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

// Guarda o número que já está no campo (primeira passagem: não alterar)
const campoInicial = await localizarCampoTelefoneFormulario(page).catch(() => null);

let numeroOriginal = "";

if (campoInicial) {
  numeroOriginal = ((await campoInicial.inputValue().catch(() => "")) || "").replace(/\D/g, "");
  console.log("[INFO] Número já presente no formulário:", numeroOriginal || "(vazio)");
}

// Só troca o número na segunda passagem (cola o já capturado, sem DDI)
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
// ETAPA 18 - ENVIAR DOCUMENTO PDF (primeiro, antes do SMS)
// ==========================================

console.log("\n==========================================");
console.log("[ETAPA 18] SELECIONAR DOCUMENTO E ENVIAR PDF");
console.log("==========================================");

const pdfPath = await pdfProvider();

await selecionarDocumentoEEnviarPDF(page, pdfPath);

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

let botaoConcluir = escopo.locator(SELETOR_BOTAO_CONCLUIR).first();

let concluirVisivel = await botaoConcluir
  .waitFor({ state: "visible", timeout: 8000 })
  .then(() => true)
  .catch(() => false);

if (!concluirVisivel) {
  console.log("[WARN] Concluir não apareceu na linha. Tentando pela página...");
  botaoConcluir = paginaVirtual.locator(SELETOR_BOTAO_CONCLUIR).last();

  concluirVisivel = await botaoConcluir
    .waitFor({ state: "visible", timeout: 5000 })
    .then(() => true)
    .catch(() => false);
}

if (concluirVisivel) {
  await botaoConcluir.scrollIntoViewIfNeeded().catch(() => {});
  await botaoConcluir.click({ force: true, timeout: 15000 }).catch(() => {});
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

const codigo = await aguardarCodigoSMS(virtual, linhaAtual);

// ==========================================
// CÓDIGO NÃO CHEGOU - CANCELAR
// ==========================================

if (!codigo) {
  ESTADO.smsFalhou = true;

  console.log("[INFO] Código não chegou em 2 minutos. Cancelando número...");

  const botaoCancelar = (linhaAtual
    ? linhaAtual.locator('button[data-tour="cancel-button"]')
    : virtual.locator('button[data-tour="cancel-button"]')
  ).first();

  const apareceuCancelar = await botaoCancelar.waitFor({
    state: "visible",
    timeout: 10000
  }).then(() => true).catch(() => false);

  if (apareceuCancelar) {
    await botaoCancelar.click({ force: true, timeout: 15000 }).catch(() => {});
    await aguardar(virtual, 1000);
    console.log("[SUCESSO] Cancelar clicado!");
  } else {
    console.log("[INFO] Botão Cancelar não encontrado.");
  }

  await page.bringToFront();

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
// NOVA ETAPA: CRIAR CONTA DE ANÚNCIOS
// ==========================================

async function criarContaAnuncios(page, empresa) {
console.log("\n==========================================");
console.log("[ETAPA] CRIAR CONTA DE ANÚNCIOS");
console.log("==========================================");

// 1) Aguardar 3 segundos
await aguardar(page, 3000);

// 2) Procurar o elemento "Contas de anúncios" (clicar no NOME/TEXTO, não no container)
console.log("[INFO] Procurando nome 'Contas de anúncios'...");

let elementoContasAnuncios = null;

// Buscar pelo texto visível "Contas de anúncios" e clicar nele
const candidatosTexto = [
  page.getByText("Contas de anúncios", { exact: true }),
  page.getByText(/Contas de anúncios/i),
  page.getByText(/Contas de anuncios/i),
];

for (const loc of candidatosTexto) {
  const qtd = await loc.count().catch(() => 0);
  for (let i = 0; i < qtd; i++) {
    const cand = loc.nth(i);
    if (await cand.isVisible().catch(() => false)) {
      elementoContasAnuncios = cand;
      console.log("[INFO] Texto 'Contas de anúncios' encontrado (candidato " + (i + 1) + "/" + qtd + ")");
      break;
    }
  }
  if (elementoContasAnuncios) break;
}

if (!elementoContasAnuncios) {
  throw new Error("Nome 'Contas de anúncios' não encontrado na tela");
}

// 3) Esperar 3 segundos e clicar no nome/texto encontrado
console.log("[INFO] Aguardando 3 segundos antes de clicar no nome...");
await aguardar(page, 3000);

await elementoContasAnuncios.scrollIntoViewIfNeeded().catch(() => {});
await aguardar(page, 500);

await elementoContasAnuncios.click({ force: true, timeout: 15000 }).catch(async () => {
  const box = await elementoContasAnuncios.boundingBox().catch(() => null);
  if (box) {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
  }
});

console.log("[SUCESSO] 'Contas de anúncios' clicado!");
await aguardar(page, 3000);

// 4) Procurar e clicar no botão "Adicionar"
console.log("[INFO] Procurando botão 'Adicionar'...");

let botaoAdicionar = null;
const seletoresAdicionar = [
'div[role="button"][data-surface*="add-asset-by-asset-type"]',
'div[role="button"]:has-text("Adicionar")',
'div[role="button"]:text-is("Adicionar")',
];

for (const sel of seletoresAdicionar) {
const candidatos = page.locator(sel);
const qtd = await candidatos.count();
const visiveis = [];
for (let i = 0; i < qtd; i++) {
const c = candidatos.nth(i);
if (await c.isVisible().catch(() => false)) visiveis.push(c);
}
if (visiveis.length > 0) {
botaoAdicionar = visiveis[visiveis.length - 1];
break;
}
}

if (!botaoAdicionar) {
throw new Error("Botão 'Adicionar' não encontrado");
}

await aguardar(page, 3000);
await botaoAdicionar.scrollIntoViewIfNeeded().catch(() => {});
await aguardar(page, 500);
await botaoAdicionar.click({ force: true, timeout: 15000 });
console.log("[SUCESSO] Botão 'Adicionar' clicado!");
await aguardar(page, 3000);

// 5) Procurar "Criar uma nova conta de anúncios"
console.log("[INFO] Procurando 'Criar uma nova conta de anúncios'...");

let criarNovaConta = null;
const seletoresCriarConta = [
'div.x6s0dn4.x78zum5.x1q0g3np.xozqiw3.x2lwn1j.xeuugli.x1iyjqo2.x8va1my.xjwep3j.x1t39747.x1wcsgtt.x1pczhz8.x1y1aw1k.xwib8y2.xmzvs34.xf159sx.x1qfufaz.x1w5wx5t.x1n2onr6.xo1l8bm.xbsr9hj.x1v911su:has-text("Criar uma nova conta de anúncios")',
'div[role="button"]:has-text("Criar uma nova conta de anúncios")',
'div[role="button"]:text-is("Criar uma nova conta de anúncios")',
];

for (const sel of seletoresCriarConta) {
const candidatos = page.locator(sel);
const qtd = await candidatos.count();
const visiveis = [];
for (let i = 0; i < qtd; i++) {
const c = candidatos.nth(i);
if (await c.isVisible().catch(() => false)) visiveis.push(c);
}
if (visiveis.length > 0) {
criarNovaConta = visiveis[visiveis.length - 1];
break;
}
}

if (!criarNovaConta) {
throw new Error("'Criar uma nova conta de anúncios' não encontrado");
}

await aguardar(page, 3000);
await criarNovaConta.scrollIntoViewIfNeeded().catch(() => {});
await aguardar(page, 500);
await criarNovaConta.click({ force: true, timeout: 15000 });
console.log("[SUCESSO] 'Criar uma nova conta de anúncios' clicado!");
await aguardar(page, 3000);

// 6) Preencher input com "CA 01"
console.log("[INFO] Procurando input para nome da conta...");

let inputNomeConta = null;

// Espera o modal/input aparecer
await aguardar(page, 2000);

// 1) IDs conhecidos (podem mudar: js_n0/js_ny etc.)
const candidatosId = [
  page.locator('input[id="js_n0"][type="text"]').first(),
  page.locator('input[id="js_ny"][type="text"]').first(),
  page.locator('input[aria-labelledby="js_n1"][type="text"]').first(),
  page.locator('input[aria-labelledby="js_nz"][type="text"]').first(),
];

for (const cand of candidatosId) {
  if (await cand.count().catch(() => 0) > 0 && await cand.isVisible().catch(() => false)) {
    inputNomeConta = cand;
    console.log("[INFO] Input localizado por id/aria-labelledby conhecido");
    break;
  }
}

// 2) Fallback: input de texto visível dentro do dialog
if (!inputNomeConta) {
  const dialog = page.locator('div[role="dialog"]').last();
  if (await dialog.count().catch(() => 0) > 0) {
    const dialogInputs = dialog.locator('input[type="text"]:visible');
    const qtdDialog = await dialogInputs.count().catch(() => 0);
    for (let i = 0; i < qtdDialog; i++) {
      const cand = dialogInputs.nth(i);
      if (await cand.isVisible().catch(() => false)) {
        inputNomeConta = cand;
        console.log("[INFO] Input localizado dentro do dialog (índice " + i + "/" + qtdDialog + ")");
        break;
      }
    }
  }
}

// 3) Fallback final: primeiro input de texto visível na página
if (!inputNomeConta) {
  const visiveis = page.locator('input[type="text"]:visible');
  const qtd = await visiveis.count().catch(() => 0);
  if (qtd > 0) {
    // prefere o último visível (geralmente o do modal recém-aberto)
    inputNomeConta = visiveis.nth(qtd - 1);
    console.log("[INFO] Input localizado por fallback genérico (total visíveis: " + qtd + ")");
  }
}

if (!inputNomeConta) {
  throw new Error("Input para nome da conta não encontrado");
}

await inputNomeConta.waitFor({ state: "visible", timeout: CONFIG.timeout });
await inputNomeConta.scrollIntoViewIfNeeded().catch(() => {});
await aguardar(page, 300);
await inputNomeConta.click({ force: true, timeout: 15000 }).catch(() => {});
await aguardar(page, 300);
const nomeContaAnuncios = limparNomeEmpresa(empresa?.nomeEmpresa) || "CA 01";
await inputNomeConta.fill("").catch(() => {});
await inputNomeConta.type(nomeContaAnuncios, { delay: 60 }).catch(async () => {
  await inputNomeConta.fill(nomeContaAnuncios);
});
console.log("[SUCESSO] Nome '" + nomeContaAnuncios + "' preenchido");
await aguardar(page, 2000);

// 7) Selecionar fuso horário "(GMT-03:00) America/Sao Paulo"
console.log("[INFO] Selecionando fuso horário (GMT-03:00) America/Sao Paulo...");

async function selecionarOpcaoCombobox(combo, textoOpcaoRegex, nome) {
  if (!combo) return false;
  await combo.scrollIntoViewIfNeeded().catch(() => {});
  await combo.click({ force: true, timeout: 15000 }).catch(() => {});
  await aguardar(page, 700);

  const listaId = await combo.getAttribute("aria-owns").catch(() => null);
  const lista = listaId ? page.locator(`#${listaId}`) : page.locator('[role="listbox"]').last();
  const apareceuLista = await lista.waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);
  if (!apareceuLista) {
    console.log("[WARN] Lista do combobox não abriu para: " + nome);
    return false;
  }

  const opcao = lista.locator('[role="option"]').filter({ hasText: textoOpcaoRegex }).first();
  if (await opcao.count().catch(() => 0) > 0 && await opcao.isVisible().catch(() => false)) {
    await opcao.click({ force: true, timeout: 15000 });
    console.log("[SUCESSO] " + nome + " selecionado");
    return true;
  }

  for (let i = 0; i < 60; i++) {
    await lista.evaluate(el => { el.scrollTop += 300; }).catch(() => {});
    await aguardar(page, 150);
    const opcao2 = lista.locator('[role="option"]').filter({ hasText: textoOpcaoRegex }).first();
    if (await opcao2.count().catch(() => 0) > 0 && await opcao2.isVisible().catch(() => false)) {
      await opcao2.click({ force: true, timeout: 15000 });
      console.log("[SUCESSO] " + nome + " selecionado após scroll");
      return true;
    }
  }
  return false;
}

let comboFuso = page.locator('div[role="combobox"]').filter({ hasText: /America\/Los Angeles|GMT-08:00|Los Angeles/i }).first();
if (!(await comboFuso.count().catch(() => 0)) || !(await comboFuso.isVisible().catch(() => false))) {
  const combos = page.locator('div[role="combobox"]:visible');
  if (await combos.count().catch(() => 0) > 0) comboFuso = combos.nth(0);
}

const fusoOk = await selecionarOpcaoCombobox(comboFuso, /America\/Sao\s*Paulo/i, "Fuso horário (America/Sao Paulo)");
if (!fusoOk) console.log("[WARN] Não foi possível confirmar seleção do fuso horário.");
await aguardar(page, 2000);

// 8) Selecionar moeda "BRL - Real brasileiro"
console.log("[INFO] Selecionando moeda BRL - Real brasileiro...");

// Tenta encontrar o combobox da moeda pelo valor atual (USD) ou pela posição (segundo combobox visível)
let comboMoeda = page.locator('div[role="combobox"]').filter({ hasText: /USD|Dólar americano|Dolar americano/i }).first();
if (!(await comboMoeda.count().catch(() => 0)) || !(await comboMoeda.isVisible().catch(() => false))) {
  const combos = page.locator('div[role="combobox"]:visible');
  const qtd = await combos.count().catch(() => 0);
  // O fuso é o primeiro, a moeda costuma ser o segundo
  if (qtd >= 2) comboMoeda = combos.nth(1);
  else if (qtd === 1) comboMoeda = combos.nth(0);
}

// Abre a lista da moeda e procura BRL (que fica no TOPO da lista)
let moedaOk = false;
if (comboMoeda) {
  await comboMoeda.scrollIntoViewIfNeeded().catch(() => {});
  await comboMoeda.click({ force: true, timeout: 15000 }).catch(() => {});
  await aguardar(page, 700);

  const listaIdMoeda = await comboMoeda.getAttribute("aria-owns").catch(() => null);
  const listaMoeda = listaIdMoeda ? page.locator("#" + listaIdMoeda) : page.locator('[role="listbox"]').last();
  const apareceuListaMoeda = await listaMoeda.waitFor({ state: "visible", timeout: 5000 }).then(() => true).catch(() => false);

  const acharEClicarBRL = async () => {
    // Busca tanto dentro da lista quanto globalmente (algumas listas renderizam opções fora do container)
    const candidatos = [
      listaMoeda.locator('[role="option"]').filter({ hasText: /BRL|Real brasileiro/i }).first(),
      page.locator('[role="option"]').filter({ hasText: /BRL|Real brasileiro/i }).first(),
    ];
    for (const op of candidatos) {
      if (await op.count().catch(() => 0) > 0 && await op.isVisible().catch(() => false)) {
        await op.click({ force: true, timeout: 15000 });
        return true;
      }
    }
    return false;
  };

  if (apareceuListaMoeda) {
    // A lista pode abrir já scrollada no meio/fim. BRL fica no TOPO.
    // 1) Força ir para o topo absoluto
    await listaMoeda.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); }).catch(() => {});
    await aguardar(page, 400);

    if (await acharEClicarBRL()) {
      console.log("[SUCESSO] Moeda (BRL - Real brasileiro) selecionada");
      moedaOk = true;
    }

    // 2) Se não apareceu, rola para CIMA repetidamente (do ponto atual até o topo)
    // Primeiro vai pro meio/fim para depois subir garantindo renderização
    if (!moedaOk) {
      await listaMoeda.evaluate(el => { el.scrollTop = el.scrollHeight; el.dispatchEvent(new Event('scroll')); }).catch(() => {});
      await aguardar(page, 300);
      for (let i = 0; i < 60 && !moedaOk; i++) {
        await listaMoeda.evaluate(el => { el.scrollTop = Math.max(0, el.scrollTop - 250); el.dispatchEvent(new Event('scroll')); }).catch(() => {});
        await aguardar(page, 200);
        if (await acharEClicarBRL()) {
          console.log("[SUCESSO] Moeda (BRL - Real brasileiro) selecionada após rolar para cima");
          moedaOk = true;
          break;
        }
      }
    }

    // 3) Fallback: começa do topo e desce devagar (caso a ordem seja inesperada)
    if (!moedaOk) {
      await listaMoeda.evaluate(el => { el.scrollTop = 0; el.dispatchEvent(new Event('scroll')); }).catch(() => {});
      await aguardar(page, 300);
      for (let i = 0; i < 80 && !moedaOk; i++) {
        if (await acharEClicarBRL()) {
          console.log("[SUCESSO] Moeda (BRL - Real brasileiro) selecionada após scroll para baixo");
          moedaOk = true;
          break;
        }
        await listaMoeda.evaluate(el => { el.scrollTop = el.scrollTop + 250; el.dispatchEvent(new Event('scroll')); }).catch(() => {});
        await aguardar(page, 150);
      }
    }

    // 4) Último recurso: digitar "BRL" para filtrar (se o combobox aceitar busca por teclado)
    if (!moedaOk) {
      try {
        await listaMoeda.evaluate(el => { el.scrollTop = 0; }).catch(() => {});
        await page.keyboard.type("BRL", { delay: 80 });
        await aguardar(page, 500);
        if (await acharEClicarBRL()) {
          console.log("[SUCESSO] Moeda (BRL - Real brasileiro) selecionada via digitação");
          moedaOk = true;
        } else {
          // tenta só "Brazil"
          await page.keyboard.press("Control+A").catch(() => {});
          await page.keyboard.type("Brazil", { delay: 80 });
          await aguardar(page, 500);
          if (await acharEClicarBRL()) {
            console.log("[SUCESSO] Moeda (BRL - Real brasileiro) selecionada via digitação 'Brazil'");
            moedaOk = true;
          }
        }
      } catch (e) {
        console.log("[WARN] Tentativa de busca por teclado falhou: " + e.message);
      }
    }
  }
}
if (!moedaOk) console.log("[WARN] Não foi possível confirmar seleção da moeda.");
await aguardar(page, 2000);

// 9) Verificar botão Avançar habilitado, esperar 2s, clicar
console.log("[INFO] Aguardando botão Avançar habilitado...");

const avancar1 = page.getByRole("button", { name: "Avançar", exact: true }).last();
await avancar1.waitFor({ state: "visible", timeout: CONFIG.timeout });

let habilitado = false;
const limiteAvancar = Date.now() + 30000;
while (Date.now() < limiteAvancar) {
const ariaDis = await avancar1.getAttribute("aria-disabled");
const dis = await avancar1.getAttribute("disabled");
if (ariaDis !== "true" && dis === null && await avancar1.isEnabled().catch(() => false)) {
habilitado = true;
break;
}
await aguardar(page, 300);
}

if (!habilitado) throw new Error("Botão Avançar não habilitou a tempo");

await aguardar(page, 2000);
await avancar1.click({ force: true, timeout: 15000 });
console.log("[SUCESSO] Primeiro Avançar clicado!");
await aguardar(page, 3000);

// 10) Segundo Avançar
console.log("[INFO] Aguardando segundo Avançar...");

const avancar2 = page.getByRole("button", { name: "Avançar", exact: true }).last();
await avancar2.waitFor({ state: "visible", timeout: CONFIG.timeout });

habilitado = false;
const limiteAvancar2 = Date.now() + 30000;
while (Date.now() < limiteAvancar2) {
const ariaDis = await avancar2.getAttribute("aria-disabled");
const dis = await avancar2.getAttribute("disabled");
if (ariaDis !== "true" && dis === null && await avancar2.isEnabled().catch(() => false)) {
habilitado = true;
break;
}
await aguardar(page, 300);
}

if (!habilitado) throw new Error("Segundo Avançar não habilitou a tempo");

await aguardar(page, 2000);
await avancar2.click({ force: true, timeout: 15000 });
console.log("[SUCESSO] Segundo Avançar clicado!");
await aguardar(page, 3000);

// 11) Esperar 2s, clicar no checkbox (seletor robusto: input[type=checkbox] visível na área)
console.log("[INFO] Procurando checkbox...");

// O checkbox não tem ID fixo; procura qualquer input[type=checkbox] visível na tela
const checkbox = page.locator('input[type="checkbox"]:visible').first();
let checkboxEncontrado = false;

if (await checkbox.count().catch(() => 0) > 0) {
  // Tenta o primeiro visível
  for (let i = 0; i < (await checkbox.count().catch(() => 0)); i++) {
    const cand = checkbox.nth(i);
    if (await cand.isVisible().catch(() => false)) {
      await cand.waitFor({ state: "visible", timeout: CONFIG.timeout }).catch(() => {});
      await aguardar(page, 500);
      await cand.click({ force: true, timeout: 15000 });
      console.log("[SUCESSO] Checkbox clicado!");
      await aguardar(page, 2000);
      checkboxEncontrado = true;
      break;
    }
  }
}

if (!checkboxEncontrado) {
  console.log("[WARN] Checkbox não encontrado, seguindo...");
}

// 12) Botão "Criar conta de anúncios" (desabilitado -> habilitado -> clicar)
console.log("[INFO] Aguardando botão 'Criar conta de anúncios' habilitar...");

let botaoCriarFinal = page.locator('div[role="button"][data-surface="/bizweb:settings/bizweb:SETTINGS/lib:add-asset-confirm-button"]').first();
if (!(await botaoCriarFinal.count().catch(() => 0))) {
  botaoCriarFinal = page.locator('div[role="button"]').filter({ hasText: "Criar conta de anúncios" }).last();
}

await botaoCriarFinal.waitFor({ state: "visible", timeout: CONFIG.timeout });
habilitado = false;
const limiteBtn = Date.now() + 60000;
while (Date.now() < limiteBtn) {
  const ariaDis = await botaoCriarFinal.getAttribute("aria-disabled").catch(() => null);
  const dis = await botaoCriarFinal.getAttribute("disabled").catch(() => null);
  const ocupado = await botaoCriarFinal.getAttribute("aria-busy").catch(() => null);
  if (ariaDis !== "true" && dis === null && ocupado !== "true" && await botaoCriarFinal.isEnabled().catch(() => false)) {
    habilitado = true;
    break;
  }
  await aguardar(page, 500);
}

if (!habilitado) {
  throw new Error("Botão 'Criar conta de anúncios' não habilitou a tempo");
}

await aguardar(page, 2000);
await botaoCriarFinal.click({ force: true, timeout: 15000 }).catch(async () => {
  const box = await botaoCriarFinal.boundingBox().catch(() => null);
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
});
console.log("[SUCESSO] 'Criar conta de anúncios' clicado!");
await aguardar(page, 3000);

// 13) Botão "Fechar" final
console.log("[INFO] Aguardando botão 'Fechar' final...");

let botaoFecharFinal = page.locator('div[role="button"]:has(div[data-sscoverage-ignore="true"]:text-is("Fechar"))').first();
if (!(await botaoFecharFinal.count().catch(() => 0)) || !(await botaoFecharFinal.isVisible().catch(() => false))) {
  botaoFecharFinal = page.locator('div[role="button"]').filter({ hasText: /^Fechar$/ }).last();
}
if (!(await botaoFecharFinal.count().catch(() => 0)) || !(await botaoFecharFinal.isVisible().catch(() => false))) {
  botaoFecharFinal = page.locator('div[role="button"]:has(svg path[d^="M14.017"])').first();
}

await botaoFecharFinal.waitFor({ state: "visible", timeout: CONFIG.timeout });
await aguardar(page, 1000);
await botaoFecharFinal.click({ force: true, timeout: 15000 }).catch(async () => {
  const box = await botaoFecharFinal.boundingBox().catch(() => null);
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2).catch(() => {});
});
console.log("[SUCESSO] Botão 'Fechar' final clicado!");

await aguardar(page, 2000);
console.log("[SUCESSO] CRIAÇÃO DE CONTA DE ANÚNCIOS CONCLUÍDA!");
}

// ==========================================
// CONTINUAÇÃO PÓS-ETAPA 18 (MANTIDO PARA COMPATIBILIDADE)
// ==========================================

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

await fecharVerificacao(page);

// ==========================================
// ETAPA 22 - INFORMAÇÕES DA EMPRESA
// ==========================================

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

const resultadoSMS2 = await tratarCodigoSMS(
  context,
  page,
  ESTADO.paginaVirtual || paginaVirtual,
  ESTADO.linhaNumero || null
);

page = resultadoSMS2.page;

if (!resultadoSMS2.codigo) {
  console.log("[WARN] Código da segunda passagem não chegou. Encerrando sem confirmar a verificação.");
  await fecharVerificacao(page);
  return { page, verificacaoFinalizada: false };
}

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

async function main() {
await validarToken();

console.log("=== FLUXO COMPLETO EM LOOP: OPORTUNIDADOS -> PORTFÓLIO -> NÚMERO -> BM -> RECEITA -> CONTA DE ANÚNCIOS -> VERIFICAÇÃO ===");
console.log("O loop só encerra quando aparecer: \"Limite atingido para o número de negócios\".\n");
console.log("CDP Endpoint: " + CONFIG.cdpEndpoint);
console.log("Chrome precisa estar rodando com: --remote-debugging-port=9222\n");

let browser;

try {
  browser = await chromium.connectOverCDP(CONFIG.cdpEndpoint);
  console.log("[INFO] Conectado ao Chrome via CDP");
} catch (e) {
  console.error("[FATAL] CDP connect failed: " + e.message);
  process.exit(1);
}

const context = browser.contexts()[0] || await browser.newContext({ viewport: null });
ESTADO.context = context;

let page = context.pages()[0] || await context.newPage();
page.setDefaultTimeout(CONFIG.timeout);
page.setDefaultNavigationTimeout(CONFIG.navigationTimeout);

page.on("close", () => console.log("[INFO] Page closed"));
context.on("close", () => console.log("[INFO] Context closed"));

let urlFiltrada = CONFIG.urlOportunidados;
let falhasConsecutivas = 0;
let ciclo = 0;

while (true) {
  ciclo++;

  console.log("\n##########################################");
  console.log("# CICLO " + ciclo);
  console.log("##########################################\n");

  if (!page || page.isClosed()) {
    page = await context.newPage();
    page.setDefaultTimeout(CONFIG.timeout);
    page.setDefaultNavigationTimeout(CONFIG.navigationTimeout);
  }

  resetarEstadoCiclo();

  let paginaVirtual = null;
  let receitaPage = null;
  void receitaPage;

  try {
    console.log("[INFO] Acessando Oportunidados...");
    await page.goto(urlFiltrada, { waitUntil: "domcontentloaded", timeout: CONFIG.navigationTimeout });
    await aguardar(page, 10000); // aguarda 10s para carregar as empresas

    if (ciclo === 1) {
      console.log("\n============================================");
      console.log("APLICA O FILTRO DE PESQUISA MANUALMENTE NO NAVEGADOR (15s)");
      console.log("============================================\n");
      await aguardar(page, 15000);
    }

    if (page.url().includes("brazilian_companies")) {
      urlFiltrada = page.url();
    }

    let empresas = await extrairEmpresas(page);

    if (empresas.length === 0) {
      if (ciclo === 1) {
        console.log("\n[NENHUMA EMPRESA ENCONTRADA] Aplique o filtro novamente no navegador.");
        await aguardarEnter();
        urlFiltrada = page.url();
        empresas = await extrairEmpresas(page);
      } else {
        console.log("\n[NENHUMA EMPRESA ENCONTRADA] Filtro já aplicado do ciclo anterior, seguindo sem confirmação.");
        urlFiltrada = page.url();
        empresas = await extrairEmpresas(page);
      }
    }

    if (empresas.length === 0) {
      console.log("\n[FIM] Nenhuma empresa encontrada. Encerrando a automação.");
      break;
    }

    const candidatas = empresas.filter(e => e.site && e.site.trim() !== "" && e.endereco && e.endereco.trim() !== "");
    console.log("\n=== EMPRESAS COM SITE E ENDEREÇO: " + candidatas.length + " ===");

    if (candidatas.length === 0) {
      console.log("\n[FIM] Nenhuma empresa com site e endereço. Encerrando a automação.");
      break;
    }

    let empresaEncontrada = null;

    for (let i = 0; i < candidatas.length; i++) {
      const empresa = candidatas[i];
      const nomeLimpo = limparNomeEmpresa(empresa.nomeEmpresa);

      if (empresaJaUsada(empresa.nomeEmpresa, empresa.cnpj)) {
        console.log("[SKIP] Já está em empresasUsadas.txt: " + nomeLimpo + " | CNPJ: " + empresa.cnpj);
        continue;
      }

      console.log("\n============================================");
      console.log("VERIFICANDO " + (i + 1) + "/" + candidatas.length + ": " + empresa.nomeEmpresa);
      console.log("============================================");

      const resultado = await verificarSiteInstitucional(browser, empresa.site, empresa.nomeEmpresa);

      if (resultado.ehInstitucional) {
        empresaEncontrada = empresa;
        console.log("\n>>> EMPRESA ENCONTRADA COM SITE INSTITUCIONAL! <<<");
        console.log("Nome: " + empresa.nomeEmpresa);
        console.log("CNPJ: " + empresa.cnpj);
        console.log("Site: " + empresa.site);
        console.log("Telefone: " + empresa.telefone);
        console.log("Email: " + empresa.email);
        break;
      }

      console.log("  -> Pulando para próxima empresa...");

      try {
        await page.goto(urlFiltrada, { waitUntil: "domcontentloaded", timeout: CONFIG.navigationTimeout });
        await aguardar(page, 2000);
      } catch (e) {
        console.log("  [WARN] Erro ao voltar para Oportunidados: " + e.message);
      }
    }

    if (!empresaEncontrada) {
      console.log("\n[FIM] Nenhum site institucional encontrado. Encerrando a automação.");
      break;
    }

    // ===== ETAPA 2: CRIAR PORTFÓLIO NO FACEBOOK =====
    console.log("\n============================================");
    console.log("ETAPA 2: CRIANDO PORTFÓLIO NO FACEBOOK");
    console.log("============================================\n");

    const criacao = await criarPortfolioFacebook(context, empresaEncontrada);

    if (criacao.limiteAtingido) {
      console.log("\n==========================================");
      console.log("[FIM] LIMITE DE NEGÓCIOS ATINGIDO");
      console.log("==========================================");
      console.log("[INFO] Empresa em processamento: " + empresaEncontrada.nomeEmpresa);
      console.log("[INFO] \"Limite atingido para o número de negócios\"");
      console.log("[INFO] Você atingiu o limite do número de negócios que pode criar no momento.");
      console.log("[INFO] A automação será encerrada.");

      await fecharAbasExtras(context, page);
      await aguardar(page, 2000);
      break;
    }

    const { fbPage, idPortfolioCriado } = criacao;

    // ===== ETAPA 3: ABRIR FORMULÁRIO DE INFORMAÇÕES DA EMPRESA =====
    await abrirEdicaoInformacoesEmpresa(fbPage, idPortfolioCriado);

    // ===== ETAPA 4: IDENTIFICAÇÃO (NOME + PAÍS) =====
    await preencherIdentificacao(fbPage, empresaEncontrada);

    // ===== ETAPA 5: ENDEREÇO =====
    console.log("\n[ETAPA 12] Interpretando endereço da empresa...");
    const dados = interpretarEndereco(empresaEncontrada.endereco);
    console.log("[INFO] Rua:", dados.rua);
    console.log("[INFO] Bairro:", dados.bairro);
    console.log("[INFO] Cidade:", dados.cidade);
    console.log("[INFO] Estado:", dados.estadoNome);
    console.log("[INFO] CEP:", dados.cep);
    console.log("[INFO] DDD:", dados.ddd);

    console.log("\n[ETAPA 13] Mapeando campos do formulário...");
    const mapa = await mapearCampos(fbPage);

    // ===== ETAPA 6: NÚMERO ALEATÓRIO (SEM NÚMERO VIRTUAL) =====
    console.log("\n[ETAPA 14] Gerando número aleatório (sem número virtual)...");
    const dddAleatorio = (dados.ddd && /^\d{2}$/.test(String(dados.ddd))) ? String(dados.ddd) : "11";
    const numeroAleatorio = dddAleatorio + "9" + String(Math.floor(10000000 + Math.random() * 90000000));
    const numeroComercial = numeroAleatorio;

    ESTADO.ddd = dados.ddd;
    ESTADO.numeroAtual = numeroComercial;
    ESTADO.paginaVirtual = null;
    ESTADO.linhaNumero = null;

    console.log("[INFO] Número aleatório gerado:", numeroComercial);

    // ===== ETAPA 7: PREENCHER CAMPOS =====
    console.log("\n[ETAPA 14.2] Preenchendo campos...");
    await preencherCampo(fbPage, mapa.rua, dados.rua, "Rua");
    await preencherCampo(fbPage, mapa.bairro, dados.bairro, "Bairro");
    await preencherCampo(fbPage, mapa.telefone, numeroComercial, "Número Comercial");
    await preencherCampo(fbPage, mapa.estado, dados.estadoNome, "Estado");
    await preencherCampo(fbPage, mapa.cep, dados.cep, "CEP");
    await preencherCampo(fbPage, mapa.cidade, dados.cidade, "Cidade");
    await preencherCampo(fbPage, mapa.site, empresaEncontrada.site, "Site");
    await preencherCampo(fbPage, mapa.fiscal, empresaEncontrada.cnpj, "Identificação Fiscal (CNPJ)");

    console.log("\n[ETAPA 14.3] Conferindo dados...");
    console.table({
      empresa: empresaEncontrada.nomeEmpresa,
      rua: dados.rua,
      bairro: dados.bairro,
      cidade: dados.cidade,
      estado: dados.estadoNome,
      cep: dados.cep,
      ddd: dados.ddd,
      numeroComercial,
      site: empresaEncontrada.site,
      cnpj: empresaEncontrada.cnpj,
    });

    // ===== ETAPA 8: SALVAR =====
    await salvarEmpresa(fbPage);

    salvarEmpresaUsada(empresaEncontrada.nomeEmpresa, empresaEncontrada.cnpj);

    // ===== ETAPA: CRIAR CONTA DE ANÚNCIOS =====
    console.log("\n[ETAPA] Criando conta de anúncios...");
    await fbPage.bringToFront().catch(() => {});
    await aguardar(fbPage, 1500);

    await criarContaAnuncios(fbPage, empresaEncontrada);

    console.log("\n==========================================");
    console.log("[SUCESSO] CICLO " + ciclo + " CONCLUÍDO!");
    console.log("==========================================");
    console.log("[INFO] Número comercial:", numeroComercial);
    console.log("[INFO] DDD utilizado:", dados.ddd);
    console.log("[INFO] CNPJ consultado:", formatarCnpj(empresaEncontrada.cnpj));

    falhasConsecutivas = 0;

    // Fecha abas extras e volta para Oportunidados para o próximo ciclo
    await fecharAbasExtras(context, page);
    await aguardar(page, 3000);
    console.log("\n[INFO] Voltando para o Oportunidados e iniciando o próximo ciclo...\n");

  } catch (e) {
    falhasConsecutivas++;

    console.error("\n[ERRO] Falha no ciclo " + ciclo + ": " + e.message);
    console.error(e.stack);

    await fecharAbasExtras(context, page);
    await aguardar(page, 2000);

    console.log("[INFO] Falhas consecutivas: " + falhasConsecutivas + " (sem limite de falhas; só para no limite da Meta).");
    console.log("[INFO] Reiniciando o ciclo...");
  }
}

console.log("\n==========================================");
console.log("[INFO] LOOP ENCERRADO");
console.log("==========================================");
console.log("[INFO] Chrome mantido aberto para conferência.");
}

main().catch(console.error);
