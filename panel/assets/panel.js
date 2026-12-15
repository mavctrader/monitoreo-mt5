// Panel web - Centro de Monitoreo MT5
// Web estática: consulta Supabase directo desde el navegador. No tiene
// servidor propio. La key de acá es la "anon/public", pensada para ir
// en código publicado - sin sesión no deja hacer nada (RLS).

const SUPABASE_URL = "https://wjmupiiwwwngigqyggex.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_YZQ9ZA7GMFJJrceE4uLVIw_-4xFmXZG";

// Ojo: la variable NO se llama "supabase" a propósito - ese nombre ya lo
// usa la librería para su objeto global (window.supabase) y declarar un
// const con el mismo nombre tira "Identifier has already been declared".
const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

const METODOS = ["Media Cross", "Stand Alone"];

const SEGUNDOS_SEÑAL_VIDA = 90;    // más que esto sin novedades = puntito en rojo
const SEGUNDOS_SIN_TARJETA = 600;  // más que esto = la cuenta deja de tener tarjeta
// El agente sube los datos una vez por minuto (INTERVALO_DATOS en agente.py),
// así que refrescar más seguido vuelve a bajar lo mismo. A 10 s el panel
// gastaba 41 MB de salida por hora abierto y la cuenta de Supabase se pasó de
// la cuota gratuita (5,5 GB sobre 5); a 30 s son 14 MB. Medido el 31/10/2026.
const INTERVALO_REFRESCO_MS = 30_000;

// Cuentas de fondeo que querés mirar como si fueran de portafolio: en vez
// del objetivo y los colchones, la tarjeta muestra el aporte de cada activo,
// igual que la tarjeta de capital inversor.
//
// No se les cambia el `tipo` a propósito. Siguen siendo de fondeo, así que
// el agente les sigue vigilando los límites y siguen en la tabla de cuentas
// de fondeo: lo único que cambia es el aspecto de la tarjeta. Para sacar una
// de acá, se borra su número de esta lista.
const LOGINS_VISTA_PORTAFOLIO = new Set([
  12115553,  // FundedNext, portafolio puesto el 14/12/2026
]);

const vistaLogin = document.getElementById("vista-login");
const vistaPanel = document.getElementById("vista-panel");
const formLogin = document.getElementById("form-login");
const errorLogin = document.getElementById("error-login");
const listaCuentas = document.getElementById("lista-cuentas");
const btnSalir = document.getElementById("btn-salir");
const plantillaCuenta = document.getElementById("plantilla-cuenta");
const cuerpoPlantillas = document.getElementById("cuerpo-plantillas");
const cuerpoResumen = document.getElementById("cuerpo-resumen");
const seccionInversor = document.getElementById("inversor-seccion");
const cuerpoInversor = document.getElementById("cuerpo-inversor");
const formPlantilla = document.getElementById("form-plantilla");

let temporizadorRefresco = null;
let plantillasCache = [];
let paresCache = [];

// Retiros por cuenta: lo cobrado, lo rechazado y lo que se quedó la firma.
let retirosCache = [];

// Ids de las cuentas de capital inversor. Se llenan al cargar su tabla y
// sirven para que no aparezcan también en la de cuentas de fondeo.
let idsInversor = new Set();

// Aporte de cada activo al portafolio. Lo dibuja la tarjeta de capital inversor.
let activosCache = [];

// Peor caída de cada cuenta entera, con la fecha en que tocó fondo.
let drawdownCache = [];

// Resultado de cada bot de la cuenta de incubación, por número mágico.
let botsCache = [];

// ---------------------------------------------------------------
// Autenticación
// ---------------------------------------------------------------

formLogin.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  errorLogin.textContent = "";
  const email = document.getElementById("email").value.trim();
  const password = document.getElementById("password").value;

  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) {
    errorLogin.textContent = "No se pudo entrar: " + error.message;
  }
});

btnSalir.addEventListener("click", async () => {
  await sb.auth.signOut();
});

sb.auth.onAuthStateChange((_evento, sesion) => {
  if (sesion) {
    mostrarPanel();
  } else {
    mostrarLogin();
  }
});

function mostrarLogin() {
  vistaLogin.hidden = false;
  vistaPanel.hidden = true;
  if (temporizadorRefresco) clearInterval(temporizadorRefresco);
}

function mostrarPanel() {
  vistaLogin.hidden = true;
  vistaPanel.hidden = false;
  cargarPlantillas().then(refrescar);
  if (temporizadorRefresco) clearInterval(temporizadorRefresco);
  temporizadorRefresco = setInterval(refrescar, INTERVALO_REFRESCO_MS);
}

// Momento del último scroll. Redibujar el panel justo mientras estás
// deslizando el dedo es lo que hacía saltar la pantalla en el celular.
let ultimoScrollEn = 0;
window.addEventListener("scroll", () => { ultimoScrollEn = Date.now(); }, { passive: true });

function refrescar() {
  if (arrastrando) return; // no mover el piso mientras se acomodan las tarjetas
  if (Date.now() - ultimoScrollEn < 2000) return; // estás mirando: se espera al ciclo siguiente
  // Primero las de capital inversor: la tabla de fondeo necesita saber
  // cuáles son para no listarlas dos veces.
  cargarInversor().then(() => Promise.all([cargarBalance(), cargarRetiros()])).then(() => cargarResumen());
  // Los activos tienen que estar en memoria antes de armar las tarjetas: la
  // de una cuenta de portafolio los muestra adentro.
  Promise.all([cargarPares(), cargarActivos(), cargarDrawdown(), cargarBots()])
    .then(cargarCuentas);
}

// ---------------------------------------------------------------
// Datos
// ---------------------------------------------------------------

async function cargarCuentas() {
  const { data, error } = await sb
    .from("cuentas")
    .select("*, estado(*), reglas(*)")
    .eq("activa", true)
    .order("alta_en");

  if (error) {
    listaCuentas.innerHTML = `<p class="error">Error cargando cuentas: ${error.message}</p>`;
    return;
  }

  // Las cuentas que ya no están en ningún MT5 se siguen viendo en la tabla de
  // arriba, pero no ocupan una tarjeta. El margen es holgado a propósito: que
  // una tarjeta no desaparezca porque el agente se reinició un minuto.
  const enVivo = data.filter((c) => {
    if (!c.estado?.visto_en) return false;
    return (Date.now() - new Date(c.estado.visto_en).getTime()) / 1000 <= SEGUNDOS_SIN_TARJETA;
  });

  if (!enVivo.length) {
    listaCuentas.innerHTML = `<p class="aviso">Ninguna cuenta está reportando en este momento.</p>`;
    return;
  }

  // No se vacía acá: de eso se encarga dibujarEnColumnas(), que además
  // sostiene el alto para que la página no dé un salto al refrescar.

  const grupos = new Map();
  const sueltas = [];
  for (const cuenta of enVivo) {
    if (cuenta.grupo) {
      if (!grupos.has(cuenta.grupo)) grupos.set(cuenta.grupo, []);
      grupos.get(cuenta.grupo).push(cuenta);
    } else {
      sueltas.push(cuenta);
    }
  }

  tarjetas = [];
  for (const [nombre, delGrupo] of grupos) {
    tarjetas.push({
      clave: `par:${nombre}`,
      cuentas: delGrupo,
      costo: costoDelPar(nombre, delGrupo),
      dibujar: () => renderizarPar(nombre, delGrupo),
    });
  }
  for (const cuenta of sueltas) {
    tarjetas.push({
      clave: `cuenta:${cuenta.id}`,
      cuentas: [cuenta],
      costo: 0,
      dibujar: () => renderizarCuenta(cuenta),
    });
  }

  // En el celular se apilan solas, primero las que más están costando. En la
  // computadora cada tarjeta va al lugar de la columna donde vos la dejaste.
  const movibles = !esPantallaChica();
  if (!movibles) tarjetas.sort((a, b) => b.costo - a.costo);

  for (const t of tarjetas) {
    // Una cuenta suelta llega como fragmento de la plantilla; un par, como
    // un contenedor ya armado. En los dos casos queremos el elemento.
    const nodo = t.dibujar();
    t.elemento = nodo instanceof DocumentFragment ? nodo.firstElementChild : nodo;
    if (movibles) hacerMovible(t);
  }

  dibujarEnColumnas();
}

// ---------------------------------------------------------------
// Orden de las tarjetas
// ---------------------------------------------------------------

const ANCHO_PANTALLA_CHICA = 700;
const ANCHO_TARJETA = 360;
const SEPARACION = 20;

let tarjetas = [];
let columnas = [];
let arrastrando = false;

function esPantallaChica() {
  return window.innerWidth <= ANCHO_PANTALLA_CHICA;
}

// Al cambiar el tamaño de la ventana entran más o menos columnas: se vuelven
// a repartir las tarjetas que ya están dibujadas, sin pedir datos de nuevo.
window.addEventListener("resize", () => {
  if (!arrastrando && tarjetas.length) dibujarEnColumnas();
});

// Las filas de costo que le corresponden a un par: las de su grupo, pero
// solo de las cuentas que hoy forman parte de él. Una cuenta retirada
// conserva el grupo en la base y sin esto seguiria sumando.
function filasDelPar(nombreGrupo, cuentas) {
  const logins = new Set((cuentas || []).map((c) => Number(c.login)));
  return paresCache.filter(
    (p) => p.grupo === nombreGrupo && logins.has(Number(p.login))
  );
}

function costoDelPar(nombreGrupo, cuentas) {
  return filasDelPar(nombreGrupo, cuentas)
    .reduce(
      (a, p) =>
        a +
        Math.abs(Number(p.spread) || 0) +
        Math.abs(Number(p.swaps) || 0) +
        Math.abs(Number(p.comisiones) || 0),
      0
    );
}

function valorGuardado(tarjeta, campo) {
  const valor = tarjeta.cuentas.map((c) => c[campo]).find((v) => v != null);
  return valor == null ? null : Number(valor);
}

// Las tarjetas viven en columnas fijas del ancho de una tarjeta, apiladas en
// orden. Así no hay superposiciones ni posiciones a medio camino: una tarjeta
// siempre ocupa un lugar concreto de una columna.
function dibujarEnColumnas() {
  // El panel se redibuja entero cada 10 segundos. Al vaciarlo la página se
  // encoge de golpe, el navegador no tiene a dónde scrollear y te devuelve
  // arriba de todo - se notaba sobre todo en el celular, donde la lista es
  // larga. Se le sostiene el alto mientras se rearma y se devuelve el scroll
  // donde estaba.
  const scrollPrevio = window.scrollY;
  const altoPrevio = listaCuentas.offsetHeight;
  if (altoPrevio) listaCuentas.style.minHeight = `${altoPrevio}px`;

  listaCuentas.innerHTML = "";

  // clientWidth incluye el relleno del panel, así que lo descuento antes de
  // ver cuántas columnas entran.
  const estilo = getComputedStyle(listaCuentas);
  const util =
    listaCuentas.clientWidth -
    parseFloat(estilo.paddingLeft) -
    parseFloat(estilo.paddingRight);

  const cantidad = esPantallaChica()
    ? 1
    : Math.max(1, Math.floor((util + SEPARACION) / (ANCHO_TARJETA + SEPARACION)));

  columnas = [];
  for (let i = 0; i < cantidad; i++) {
    const div = document.createElement("div");
    div.className = "columna";
    listaCuentas.appendChild(div);
    columnas.push(div);
  }

  const porColumna = Array.from({ length: cantidad }, () => []);
  const sinLugar = [];
  for (const t of tarjetas) {
    const col = valorGuardado(t, "columna");
    if (col == null || col >= cantidad) sinLugar.push(t);
    else porColumna[col].push(t);
  }

  for (const lista of porColumna) {
    lista.sort((a, b) => (valorGuardado(a, "orden") ?? 0) - (valorGuardado(b, "orden") ?? 0));
  }

  // Las que nunca se ubicaron van a la columna que tenga menos tarjetas.
  for (const t of sinLugar) {
    const masCorta = porColumna.reduce(
      (mejor, lista, i) => (lista.length < porColumna[mejor].length ? i : mejor),
      0
    );
    porColumna[masCorta].push(t);
  }

  porColumna.forEach((lista, i) => {
    for (const t of lista) columnas[i].appendChild(t.elemento);
  });

  // El alto se libera recién después de acomodar el scroll: algunos
  // navegadores del celular recalculan el scroll un cuadro más tarde, y si se
  // suelta antes te vuelven a mandar arriba.
  if (window.scrollY !== scrollPrevio) window.scrollTo(0, scrollPrevio);
  requestAnimationFrame(() => {
    listaCuentas.style.minHeight = "";
    if (window.scrollY !== scrollPrevio) window.scrollTo(0, scrollPrevio);
  });
}

function hacerMovible(tarjeta) {
  const el = tarjeta.elemento;
  el.classList.add("movible");

  el.addEventListener("pointerdown", (ev) => {
    // Los controles de la tarjeta siguen funcionando: no se arrastra desde
    // un desplegable, un campo de texto o un botón.
    if (ev.target.closest("select, input, button, a, summary")) return;
    ev.preventDefault();

    const caja = el.getBoundingClientRect();
    const agarreX = ev.clientX - caja.left;
    const agarreY = ev.clientY - caja.top;

    // Un hueco del mismo alto marca el lugar que va a ocupar al soltarla.
    const hueco = document.createElement("div");
    hueco.className = "hueco";
    hueco.style.height = `${caja.height}px`;
    el.parentElement.insertBefore(hueco, el);

    arrastrando = true; // el refresco automático espera a que sueltes
    el.classList.add("arrastrando");
    el.style.width = `${caja.width}px`;
    el.style.left = `${caja.left}px`;
    el.style.top = `${caja.top}px`;

    const mover = (e) => {
      el.style.left = `${e.clientX - agarreX}px`;
      el.style.top = `${e.clientY - agarreY}px`;
      ubicarHueco(hueco, el, e.clientX, e.clientY);
    };

    const soltar = async () => {
      window.removeEventListener("pointermove", mover);
      window.removeEventListener("pointerup", soltar);
      window.removeEventListener("pointercancel", soltar);

      el.classList.remove("arrastrando");
      el.removeAttribute("style");
      hueco.parentElement.insertBefore(el, hueco);
      hueco.remove();

      // Recién suelto el freno del refresco cuando la base ya tiene la
      // ubicación nueva: si no, una lectura a medio camino trae la vieja y
      // la tarjeta salta de vuelta.
      await guardarUbicaciones();
      arrastrando = false;
    };

    window.addEventListener("pointermove", mover);
    window.addEventListener("pointerup", soltar);
    // Si el navegador corta el gesto (salir de la ventana, otro dedo), se
    // cierra igual: si no, el refresco quedaría frenado para siempre.
    window.addEventListener("pointercancel", soltar);
  });
}

// Mueve el hueco a la columna que está debajo del cursor, en la posición que
// corresponda según la altura.
function ubicarHueco(hueco, el, x, y) {
  // La columna cuyo centro quede más cerca del cursor, aunque el cursor se
  // haya salido del borde del panel.
  let destino = columnas[0];
  let menor = Infinity;
  for (const columna of columnas) {
    const caja = columna.getBoundingClientRect();
    const distancia = Math.abs(x - (caja.left + caja.width / 2));
    if (distancia < menor) {
      menor = distancia;
      destino = columna;
    }
  }

  const hermanas = [...destino.children].filter((h) => h !== hueco && h !== el);
  const siguiente = hermanas.find((h) => {
    const caja = h.getBoundingClientRect();
    return y < caja.top + caja.height / 2;
  });

  destino.insertBefore(hueco, siguiente ?? null);
}

async function guardarUbicaciones() {
  for (let i = 0; i < columnas.length; i++) {
    const hijas = [...columnas[i].children];
    for (let j = 0; j < hijas.length; j++) {
      const tarjeta = tarjetas.find((t) => t.elemento === hijas[j]);
      if (!tarjeta) continue;
      for (const c of tarjeta.cuentas) {
        // La copia en memoria se actualiza igual que la base: así un
        // redibujado por zoom o por cambio de tamaño no revive la ubicación
        // anterior mientras tanto.
        if (c.columna === i && c.orden === j) continue;
        c.columna = i;
        c.orden = j;
        const { error } = await sb
          .from("cuentas")
          .update({ columna: i, orden: j })
          .eq("id", c.id);
        if (error) {
          alert("No se pudo guardar la ubicación: " + error.message);
          return;
        }
      }
    }
  }
}

// En un par inverso el movimiento del precio se cancela entre las dos puntas,
// así que lo que queda del resultado combinado es el costo de operar: spread,
// comisiones y swaps.
async function cargarPares() {
  const { data, error } = await sb.from("resumen_pares").select("*");
  if (!error) paresCache = data;
}

function renderizarPar(nombreGrupo, cuentas) {
  const contenedor = document.createElement("article");
  contenedor.className = "par";

  const encabezado = document.createElement("header");
  encabezado.className = "par-header";
  const subtitulo = cuentas.find((c) => c.grupo_subtitulo)?.grupo_subtitulo;
  encabezado.innerHTML = `<span class="par-nombre">${nombreGrupo}</span>${subtitulo ? `<span class="par-subtitulo">${subtitulo}</span>` : ""}`;

  contenedor.appendChild(encabezado);

  // Master primero, después las slave.
  // El que manda arriba, el que copia abajo. Los nombres cambian según el
  // copiador: master/slave en el sistema viejo, primario/secundario en el
  // nuevo. La jerarquía es la misma.
  const orden = { master: 0, primario: 0, slave: 1, secundario: 1 };
  const ordenadas = [...cuentas].sort((a, b) => (orden[a.rol] ?? 2) - (orden[b.rol] ?? 2));
  for (const cuenta of ordenadas) {
    contenedor.appendChild(renderizarCuenta(cuenta));
  }

  const costos = renderizarCostosDelPar(nombreGrupo, cuentas);
  if (costos) contenedor.appendChild(costos);

  return contenedor;
}

// Lo que el par deja en el camino: una barra por cuenta, partida en spread,
// swap y comisión, más el total de las dos.
// El costo se arma con las cuentas que el cuadro está mostrando, no con todo
// lo que lleve ese nombre de grupo. Una cuenta retirada deja de reportar y
// sale del cuadro, pero su grupo le queda puesto en la base: sin este filtro
// seguía sumando su histórico al costo de un par al que ya no pertenece.
function renderizarCostosDelPar(nombreGrupo, cuentas) {
  const filas = filasDelPar(nombreGrupo, cuentas);
  if (!filas.length) return null;

  const bloque = document.createElement("div");
  bloque.className = "par-costos";

  let total = 0;
  for (const f of filas) {
    const partes = [
      { clase: "seg-spread", etiqueta: "spread", valor: Math.abs(Number(f.spread) || 0) },
      { clase: "seg-swap", etiqueta: "swap", valor: Math.abs(Number(f.swaps) || 0) },
      { clase: "seg-comision", etiqueta: "comisión", valor: Math.abs(Number(f.comisiones) || 0) },
    ];
    const suma = partes.reduce((a, p) => a + p.valor, 0);
    total += suma;

    const nombre = f.prop_firm || `#${f.login}`;
    const segmentos = suma > 0
      ? partes
          .filter((p) => p.valor > 0)
          .map((p) => `<span class="${p.clase}" style="width:${(p.valor / suma) * 100}%" title="${p.etiqueta} ${formatearMoneda(p.valor)}"></span>`)
          .join("")
      : "";

    const fila = document.createElement("div");
    fila.className = "costo-cuenta";
    fila.innerHTML = `
      <div class="costo-encabezado">
        <span class="costo-nombre">${nombre}</span>
        <span class="costo-total">${formatearMoneda(suma)}</span>
      </div>
      <div class="costo-barra">${segmentos}</div>
      <div class="costo-leyenda">
        ${partes.map((p) => `<span class="punto ${p.clase}"></span>${p.etiqueta} ${formatearMoneda(p.valor)}`).join(" ")}
      </div>`;
    bloque.appendChild(fila);
  }

  const resumen = document.createElement("div");
  resumen.className = "costo-resumen";
  resumen.innerHTML = `<span class="etiqueta">Costo del par</span><span>${formatearMoneda(total)}</span>`;
  bloque.appendChild(resumen);

  return bloque;
}

function renderizarCuenta(cuenta) {
  const nodo = plantillaCuenta.content.cloneNode(true);
  const estado = cuenta.estado; // 1:1
  const reglas = cuenta.reglas; // 1:1

  // En una cuenta de fondeo el encabezado es "fase | símbolo". Cuando no hay
  // fase -las de capital inversor no la tienen- se usa el nombre de la
  // plataforma, que es como la reconocés: "Darwinex Zero", no el número.
  const partesTitulo = [cuenta.fase, cuenta.simbolo_principal].filter(Boolean);
  nodo.querySelector(".cuenta-alias").textContent = partesTitulo.length
    ? partesTitulo.join(" | ")
    : (cuenta.alias || cuenta.prop_firm || `Cuenta ${cuenta.login}`);
  nodo.querySelector(".cuenta-login").textContent = `#${cuenta.login}`;
  nodo.querySelector(".cuenta-broker").textContent = cuenta.broker || "";

  const insigniaRol = nodo.querySelector(".insignia-rol");
  if (cuenta.rol) {
    insigniaRol.textContent = cuenta.rol.toUpperCase();
    insigniaRol.classList.add(`rol-${cuenta.rol}`);
  } else {
    insigniaRol.hidden = true;
  }

  const avisoSlave = nodo.querySelector(".aviso-slave");
  // El aviso vale para la punta que copia, se llame slave o secundaria.
  const copia = cuenta.rol === "slave" || cuenta.rol === "secundario";
  if (copia && cuenta.slave_allowed === false) {
    avisoSlave.hidden = false;
    avisoSlave.textContent = `⚠ ${cuenta.rol} en firma que no permite copiar (${cuenta.prop_firm || "prop firm"}, login ${cuenta.login})`;
  }

  const indAlgo = nodo.querySelector(".algo-trading");
  const indSeñal = nodo.querySelector("[title='Señal de vida']");

  if (estado) {
    // Mismo símbolo que usa MT5: triángulo verde encendido, cuadrado rojo apagado.
    indAlgo.textContent = estado.algo_trading ? "▶" : "■";
    indAlgo.title = estado.algo_trading ? "Algo Trading encendido" : "Algo Trading apagado";
    indAlgo.classList.add(estado.algo_trading ? "on" : "off");
    const segundos = (Date.now() - new Date(estado.visto_en).getTime()) / 1000;
    indSeñal.classList.add(segundos <= SEGUNDOS_SEÑAL_VIDA ? "on" : "off");
    indSeñal.title = segundos <= SEGUNDOS_SEÑAL_VIDA
      ? "Con señal"
      : `Sin señal hace ${Math.round(segundos)}s`;

    ponerMetrica(nodo, ".m-saldo", estado.saldo);
    ponerMetrica(nodo, ".m-flotante", estado.flotante, true);
  } else {
    indAlgo.textContent = "■";
    indSeñal.classList.add("off");
    indSeñal.title = "Nunca dio señal";
  }

  // Ni el portafolio ni la incubadora tienen objetivo ni colchón contra un
  // límite: en su lugar va el resultado de cada estrategia.
  if (cuenta.tipo === "capital_inversor"
      || LOGINS_VISTA_PORTAFOLIO.has(Number(cuenta.login))) {
    renderizarActivosDeLaCuenta(nodo, cuenta);
  } else if (cuenta.tipo === "incubadora") {
    renderizarEstrategias(nodo, cuenta);
  } else {
    renderizarObjetivos(nodo, estado, reglas);
  }

  return nodo;
}


// Una cuenta de portafolio o de incubación se mira por ESTRATEGIA, no por
// activo: dos estrategias pueden operar el mismo símbolo y al agruparlas por
// activo se pierden las dos. El número mágico es lo único que las separa.
//
// Las cuatro mejores van con todo el detalle; el resto, en una línea sola.
const ESTRATEGIAS_PRINCIPALES = 4;
// Cuántas más se listan en el desplegable, debajo de las principales.
const ESTRATEGIAS_EN_LISTA = 20;

// Cuentas cuyo desplegable de estrategias dejaste abierto. Se recuerda acá
// porque la tarjeta se vuelve a dibujar en cada refresco.
const restoDesplegado = new Set();

function renderizarEstrategias(nodo, cuenta) {
  const bloque = nodo.querySelector(".cuenta-objetivos");
  bloque.innerHTML = "";
  bloque.classList.add("cuenta-estrategias");

  const todas = botsCache
    .filter((b) => b.cuenta_id === cuenta.id)
    .sort(ordenEstrategias);

  if (!todas.length) {
    bloque.innerHTML = `<p class="aviso-chico">Todavía no hay operaciones de ninguna estrategia.</p>`;
    return;
  }

  // Las cuatro principales van con activos DISTINTOS: cuatro versiones de la
  // misma estrategia sobre el mismo símbolo no dicen nada nuevo, y taparían
  // a la mejor de otro activo. Si una de abajo supera a una principal, sube
  // sola en el próximo refresco y la superada baja: el orden manda.
  const principales = [];
  const usados = new Set();
  for (const b of todas) {
    if (principales.length >= ESTRATEGIAS_PRINCIPALES) break;
    if (Number(b.ganancia) <= 0) break; // en principal solo van las que ganan
    const simbolo = b.simbolo || `magic:${b.magic}`;
    if (usados.has(simbolo)) continue;
    usados.add(simbolo);
    principales.push(b);
  }

  const enPrincipal = new Set(principales.map((b) => b.magic));
  // Solo las veinte mejores de las que quedan: más abajo de ahí ya no aportan
  // nada para decidir.
  const enPositivo = todas.filter((b) => !enPrincipal.has(b.magic) && Number(b.ganancia) > 0);
  const resto = enPositivo.slice(0, ESTRATEGIAS_EN_LISTA);
  const negativas = todas.filter((b) => Number(b.ganancia) <= 0).length;

  const mayor = Math.max(...principales.map((b) => Math.abs(Number(b.ganancia) || 0)), 1);
  for (const b of principales) bloque.appendChild(filaEstrategia(b, mayor));

  if (resto.length) {
    const desplegable = document.createElement("details");
    desplegable.className = "estrategias-resto";
    // La tarjeta se rearma entera cada 10 segundos. Sin esto, el desplegable
    // se cerraba solo apenas lo abrías.
    desplegable.open = restoDesplegado.has(cuenta.id);
    desplegable.addEventListener("toggle", () => {
      if (desplegable.open) restoDesplegado.add(cuenta.id);
      else restoDesplegado.delete(cuenta.id);
    });
    const titulo = document.createElement("summary");
    titulo.textContent = `Otras en positivo · ${resto.length}`
      + (enPositivo.length > resto.length ? ` de ${enPositivo.length}` : "");
    desplegable.appendChild(titulo);
    for (const b of resto) desplegable.appendChild(filaEstrategiaCompacta(b));
    bloque.appendChild(desplegable);
  }
}

// Primero las que ganan, ordenadas por ganancia sobre drawdown. Después las
// que pierden, de menor a mayor pérdida.
//
// El cociente solo se usa entre las ganadoras: en una que pierde da siempre
// alrededor de -1 y no dice nada. Y una ganadora que todavía no tuvo ninguna
// caída va última entre las ganadoras, no primera: no es que sea perfecta,
// es que todavía no hay con qué medirla.
function ordenEstrategias(a, b) {
  const ga = Number(a.ganancia) || 0;
  const gb = Number(b.ganancia) || 0;
  if ((ga > 0) !== (gb > 0)) return gb > 0 ? 1 : -1;
  if (ga <= 0) return gb - ga;

  const ra = Number(a.recuperacion);
  const rb = Number(b.recuperacion);
  if (!Number.isFinite(ra)) return Number.isFinite(rb) ? 1 : 0;
  if (!Number.isFinite(rb)) return -1;
  return rb - ra;
}

// El título lleva el número mágico, que es lo que identifica al bot dentro
// del terminal, y la línea de abajo el código de la estrategia que hay en
// ese gráfico (el nombre del .ex5, que el agente lee de la plantilla).
// Antes el magic salía dos veces -arriba y abajo- y el código no salía
// nunca. Si el gráfico todavía no tiene código leído, esa línea no muestra
// nada: repetir el magic no aporta.
function filaEstrategia(b, mayor) {
  const ganancia = Number(b.ganancia) || 0;
  const hoy = Number(b.hoy) || 0;
  const recuperacion = Number(b.recuperacion);


  const operando = Number(b.abiertas) > 0;

  const fila = document.createElement("div");
  fila.className = "costo-cuenta activo-bloque estrategia-principal";
  fila.innerHTML = `
    <div class="costo-encabezado">
      <span class="costo-nombre">
        <span class="punto-operando ${operando ? "on" : "off"}" title="${operando ? `${b.abiertas} posición${b.abiertas > 1 ? "es" : ""} abierta${b.abiertas > 1 ? "s" : ""}` : "Sin posiciones abiertas"}"></span>
        Magic ${b.magic}
      </span>
      <span class="activo-cifras">
        <span class="activo-hoy ${hoy < 0 ? "negativo" : hoy > 0 ? "positivo" : "tenue"}" title="Lo que dejó hoy (operaciones cerradas desde las 00:00 UTC)">hoy ${hoy > 0 ? "+" : ""}${formatearMoneda(hoy)}</span>
        <span class="${ganancia < 0 ? "negativo" : "positivo"}">${formatearMoneda(ganancia)}</span>
      </span>
    </div>
    <div class="estrategia-datos">
      <span class="bot-simbolo">${b.simbolo || "-"}</span>
      ${b.nombre
        ? `<span class="bot-magic" title="Código de la estrategia que hay en el gráfico">${b.nombre}</span>`
        : ""}
      ${ganancia > 0 && Number.isFinite(recuperacion)
        ? `<span title="Ganancia dividida por la peor caída que tuvo">${recuperacion.toFixed(1)}×</span>`
        : ""}
      <span title="Operaciones cerradas${b.operaciones ? ` · ${Math.round((b.ganadoras / b.operaciones) * 100)}% ganadoras` : ""}">${b.operaciones} ops</span>
    </div>
    <div class="barra-aporte"><span class="barra-relleno ${ganancia < 0 ? "resta" : "suma"}" style="width:${(Math.abs(ganancia) / mayor) * 100}%"></span></div>
    ${textoDrawdown(b)}
  `;
  return fila;
}

// Las que no entran en las cuatro principales: magic, activo, ganancia sobre
// drawdown, operaciones y resultado. Va el magic y no el nombre porque los
// nombres son todos parecidos ("Strategy 1.2.23(1) - Improved 2.1.4") y el
// numero es lo que identifica de verdad a cada una. El nombre queda en el
// titulo, al pasar el mouse.
function filaEstrategiaCompacta(b) {
  const ganancia = Number(b.ganancia) || 0;
  const recuperacion = Number(b.recuperacion);
  const aciertos = b.operaciones ? Math.round((b.ganadoras / b.operaciones) * 100) : null;

  const fila = document.createElement("div");
  fila.className = "estrategia-compacta";
  fila.innerHTML = `
    <span class="punto-operando ${Number(b.abiertas) > 0 ? "on" : "off"}"></span>
    <span class="compacta-nombre" title="${b.nombre || ""}">#${b.magic}</span>
    <span class="bot-simbolo">${b.simbolo || "-"}</span>
    <span class="compacta-ratio" title="Ganancia dividida por la peor caída que tuvo">${
      Number.isFinite(recuperacion) ? `${recuperacion.toFixed(1)}×` : "-"
    }</span>
    <span class="compacta-ops" title="Operaciones cerradas${aciertos != null ? ` · ${aciertos}% ganadoras` : ""}">${b.operaciones} ops</span>
    <span class="${ganancia < 0 ? "negativo" : "positivo"}">${formatearMoneda(ganancia)}</span>
  `;
  return fila;
}

// Los que ya salieron del portafolio van siempre al final, sin importar su
// resultado: son registro histórico, no algo que estés mirando hoy.
function ordenActivos(a, b) {
  const ea = a.en_cartera === false ? 1 : 0;
  const eb = b.en_cartera === false ? 1 : 0;
  if (ea !== eb) return ea - eb;
  return Number(b.neto) - Number(a.neto);
}

// Reemplaza el bloque de objetivos por el ranking de activos: cuál le suma
// al portafolio y cuál le resta, con los costos de cada uno debajo.
function renderizarActivosDeLaCuenta(nodo, cuenta) {
  const bloque = nodo.querySelector(".cuenta-objetivos");
  bloque.innerHTML = "";
  bloque.classList.add("cuenta-activos");

  const activos = activosCache
    .filter((a) => a.cuenta_id === cuenta.id)
    .sort(ordenActivos);

  if (!activos.length) {
    bloque.innerHTML = `<p class="aviso-chico">Todavía no hay operaciones registradas.</p>`;
    return;
  }

  const mayor = Math.max(...activos.map((a) => Math.abs(Number(a.neto) || 0)), 1);

  const titulo = document.createElement("div");
  titulo.className = "titulo-bloque";
  titulo.textContent = "Aporte por activo";
  bloque.appendChild(titulo);

  for (const a of activos) {
    bloque.appendChild(a.en_cartera === false ? filaDeActivoRetirado(a) : filaDeActivo(a, mayor));
  }

  const suma = (campo) => activos.reduce((t, a) => t + (Number(a[campo]) || 0), 0);
  const hoyTotal = suma("hoy");
  const total = document.createElement("div");
  total.className = "activo-total";
  total.innerHTML = `
    <span class="etiqueta">Total del portafolio</span>
    <span class="activo-cifras">
      <span class="activo-hoy ${hoyTotal < 0 ? "negativo" : hoyTotal > 0 ? "positivo" : "tenue"}">hoy ${hoyTotal > 0 ? "+" : ""}${formatearMoneda(hoyTotal)}</span>
      <span class="${suma("neto") < 0 ? "negativo" : "positivo"}">${formatearMoneda(suma("neto"))}</span>
    </span>
  `;
  bloque.appendChild(total);

  // La peor caída del portafolio entero. No es la suma de las caídas de cada
  // activo: esas pasan en momentos distintos y se tapan entre ellas.
  const dd = drawdownCache.find((d) => d.cuenta_id === cuenta.id);
  if (dd && Number(dd.drawdown_max) !== 0) {
    const fila = document.createElement("div");
    fila.className = "activo-drawdown drawdown-portafolio";
    fila.innerHTML = `
      <span class="etiqueta" title="La caída más grande que tuvo el portafolio desde su mejor momento">Drawdown máx. del portafolio</span>
      <span class="negativo">${formatearMoneda(dd.drawdown_max)}</span>
      <span class="drawdown-fecha">${dd.drawdown_en ? new Date(dd.drawdown_en).toLocaleDateString("es", { day: "2-digit", month: "2-digit", year: "2-digit" }) : "-"}</span>
    `;
    bloque.appendChild(fila);
  }
}

// Un activo al que ya le sacaste el bot: ni gráfico abierto ni posición
// viva. No lleva barras ni desglose de costos, porque no hay nada que
// vigilar — solo queda el registro de lo que dejó y cuándo se retiró.
function filaDeActivoRetirado(a) {
  const neto = Number(a.neto) || 0;
  const cuando = a.ultima
    ? new Date(a.ultima).toLocaleDateString("es", { day: "2-digit", month: "2-digit", year: "2-digit" })
    : "-";

  const fila = document.createElement("div");
  fila.className = "activo-bloque activo-retirado";
  fila.innerHTML = `
    <div class="costo-encabezado">
      <span class="costo-nombre">
        ${a.simbolo}
        ${a.magics ? `<span class="activo-magic">#${a.magics}</span>` : ""}
        <span class="marca-retirado" title="Ya no está en el portafolio">retirado</span>
      </span>
      <span class="${neto < 0 ? "negativo" : "positivo"}">${formatearMoneda(neto)}</span>
    </div>
    <div class="activo-drawdown">
      <span class="etiqueta">Drawdown máx.</span>
      <span>${a.drawdown_max != null ? formatearMoneda(a.drawdown_max) : "-"}</span>
      <span class="drawdown-fecha">${cuando}</span>
    </div>
  `;
  return fila;
}

function filaDeActivo(a, mayor) {
  const neto = Number(a.neto) || 0;

  // Mismos tres costos y los mismos colores que en el costo del par.
  const partes = [
    { clase: "seg-spread", etiqueta: "spread", valor: Math.abs(Number(a.spread) || 0) },
    { clase: "seg-swap", etiqueta: "swap", valor: Math.abs(Number(a.swap) || 0) },
    { clase: "seg-comision", etiqueta: "comisión", valor: Math.abs(Number(a.comision) || 0) },
  ];
  const costo = partes.reduce((t, p) => t + p.valor, 0);
  const segmentos = costo > 0
    ? partes
        .filter((p) => p.valor > 0)
        .map((p) => `<span class="${p.clase}" style="width:${(p.valor / costo) * 100}%" title="${p.etiqueta} ${formatearMoneda(p.valor)}"></span>`)
        .join("")
    : "";

  const hoy = Number(a.hoy) || 0;

  // Operando = tiene posicion abierta ahora mismo en ese activo.
  const operando = Number(a.abiertas) > 0;
  const magics = (a.magics || "").trim();


  const fila = document.createElement("div");
  fila.className = "costo-cuenta activo-bloque";
  fila.innerHTML = `
    <div class="costo-encabezado">
      <span class="costo-nombre">
        <span class="punto-operando ${operando ? "on" : "off"}" title="${operando ? `Operando: ${a.abiertas} posición${a.abiertas > 1 ? "es" : ""} abierta${a.abiertas > 1 ? "s" : ""}` : "Sin posiciones abiertas"}"></span>
        ${a.simbolo}
        ${magics ? `<span class="activo-magic" title="Número mágico del robot que opera este activo">#${magics}</span>` : ""}
      </span>

      <span class="activo-cifras">
        <span class="activo-hoy ${hoy < 0 ? "negativo" : hoy > 0 ? "positivo" : "tenue"}" title="Lo que dejó hoy este activo (operaciones cerradas desde las 00:00 UTC)">hoy ${hoy > 0 ? "+" : ""}${formatearMoneda(hoy)}</span>
        <span class="${neto < 0 ? "negativo" : "positivo"}">${formatearMoneda(neto)}</span>
      </span>
    </div>
    <div class="barra-aporte"><span class="barra-relleno ${neto < 0 ? "resta" : "suma"}" style="width:${(Math.abs(neto) / mayor) * 100}%"></span></div>
    <div class="costo-encabezado activo-costo-total">
      <span class="etiqueta">Costo</span>
      <span class="costo-total">${formatearMoneda(costo)}</span>
    </div>
    <div class="costo-barra">${segmentos}</div>
    <div class="costo-leyenda">
      ${partes.map((p) => `<span class="punto ${p.clase}"></span>${p.etiqueta} ${formatearMoneda(p.valor)}`).join(" ")}
    </div>
    ${textoDrawdown(a)}
  `;
  return fila;
}

// La caída más grande que tuvo este activo desde su mejor momento, y cuándo
// tocó ese fondo. Se calcula sobre las operaciones ya cerradas.
function textoDrawdown(a) {
  if (a.drawdown_max == null || Number(a.drawdown_max) === 0) return "";
  const cuando = a.drawdown_en
    ? new Date(a.drawdown_en).toLocaleDateString("es", { day: "2-digit", month: "2-digit", year: "2-digit" })
    : "-";
  return `
    <div class="activo-drawdown">
      <span class="etiqueta">Drawdown máx.</span>
      <span class="negativo">${formatearMoneda(a.drawdown_max)}</span>
      <span class="drawdown-fecha">${cuando}</span>
    </div>`;
}

function renderizarObjetivos(nodo, estado, reglas) {
  const elHoy = nodo.querySelector(".valor-hoy");
  const elAcumulado = nodo.querySelector(".valor-acumulado");
  const elTextoObjetivo = nodo.querySelector(".texto-objetivo");
  const elTextoColchonDia = nodo.querySelector(".texto-colchon-dia");
  const elTextoColchonTotal = nodo.querySelector(".texto-colchon-total");
  const barraObjetivo = nodo.querySelector(".barra-objetivo-relleno");
  const barraColchonDia = nodo.querySelector(".barra-colchon-dia");
  const barraColchonTotal = nodo.querySelector(".barra-colchon-total");

  if (!estado) {
    elHoy.textContent = elAcumulado.textContent = "-";
    elTextoObjetivo.textContent = elTextoColchonDia.textContent = elTextoColchonTotal.textContent = "Sin datos";
    return;
  }

  const equity = estado.equity;
  const saldoInicial = reglas?.saldo_inicial;
  const hoy = estado.equity_inicio_dia != null ? equity - estado.equity_inicio_dia : null;
  const acumulado = saldoInicial != null ? equity - saldoInicial : null;

  ponerConSigno(elHoy, hoy, saldoInicial);
  ponerConSigno(elAcumulado, acumulado, saldoInicial);

  const objetivo = reglas?.objetivo_fase;
  if (objetivo != null && acumulado != null) {
    const faltan = objetivo - acumulado;
    elTextoObjetivo.innerHTML = faltan > 0
      ? `faltan ${vivo(faltan)} / ${formatearMoneda(objetivo)}`
      : "objetivo cumplido";
    ponerBarra(barraObjetivo, (acumulado / objetivo) * 100);
  } else {
    elTextoObjetivo.textContent = "Sin objetivo";
    ponerBarra(barraObjetivo, 0);
  }

  const drawdownMax = reglas?.drawdown_max;
  let colchonTotal = null;
  if (drawdownMax != null && saldoInicial != null) {
    // Con drawdown estático el piso es fijo. Con trailing persigue al equity
    // más alto que tuvo la cuenta y no se detiene nunca: si llegó a 55.000, el
    // piso queda en 52.250 aunque haya arrancado en 50.000.
    const maximo = estado.equity_maximo ?? saldoInicial;
    const piso = reglas.drawdown_trailing
      ? maximo - drawdownMax
      : saldoInicial - drawdownMax;

    colchonTotal = equity - piso;
    const pct = (colchonTotal / drawdownMax) * 100;
    elTextoColchonTotal.innerHTML = `${vivo(colchonTotal)} (${Math.round(pct)}%)`;
    ponerBarra(barraColchonTotal, pct);

    // Con trailing el piso es un número que se mueve, y conviene tenerlo a la
    // vista: es el precio exacto por debajo del cual se cae la cuenta. Al lado
    // va el máximo que lo empuja, para entender por qué está donde está.
    if (reglas.drawdown_trailing) {
      const fila = document.createElement("div");
      fila.className = "fila-trailing";
      fila.innerHTML = `
        <span class="etiqueta" title="Equity más alto alcanzado menos el drawdown permitido. Sube con cada máximo nuevo y nunca baja.">Piso trailing</span>
        <span class="dato-vivo">${formatearMoneda(piso)}</span>
        <span class="tenue" title="Equity más alto que alcanzó la cuenta">máx. ${formatearMoneda(maximo)}</span>
      `;
      nodo.querySelector(".cuenta-objetivos").appendChild(fila);
    }
  } else {
    elTextoColchonTotal.textContent = "Sin reglas";
    ponerBarra(barraColchonTotal, 0);
  }

  // El colchón del día nunca puede superar lo que queda de colchón total:
  // aunque el permiso diario sea mayor, la cuenta revienta antes por la
  // pérdida máxima. Es como lo muestran las propias prop firms.
  const perdidaDiariaMax = reglas?.perdida_diaria_max;
  if (perdidaDiariaMax != null && hoy != null) {
    let colchon = perdidaDiariaMax + hoy;
    if (colchonTotal != null) colchon = Math.min(colchon, colchonTotal);
    const pct = (colchon / perdidaDiariaMax) * 100;
    elTextoColchonDia.innerHTML = `${vivo(colchon)} (${Math.round(pct)}%)`;
    ponerBarra(barraColchonDia, pct);
  } else {
    elTextoColchonDia.textContent = "Sin dato de hoy todavía";
    ponerBarra(barraColchonDia, 0);
  }
}

// Resalta el número que cambia, dejando el texto fijo en gris.
function vivo(v) {
  return `<span class="dato-vivo">${formatearMoneda(v)}</span>`;
}

function ponerBarra(el, pct) {
  el.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  el.classList.toggle("critico", pct < 20);
  el.classList.toggle("alerta", pct >= 20 && pct < 50);
}

function ponerConSigno(el, v, base) {
  if (v == null) {
    el.textContent = "-";
    return;
  }
  const signo = v >= 0 ? "+" : "";
  let texto = signo + formatearMoneda(v);
  if (base) {
    const pct = ((v / base) * 100).toFixed(1).replace(".", ",");
    texto += ` <span class="pct-secundario">(${signo}${pct}%)</span>`;
  }
  el.innerHTML = texto;
  el.classList.add(v < 0 ? "negativo" : "positivo");
}

// ---------------------------------------------------------------
// Estado general de las cuentas de fondeo (una línea por cuenta)
// ---------------------------------------------------------------

// yaReintento corta la recursión: si al completar reglas la tabla se vuelve a
// pedir y vuelve a faltar lo mismo, se dibuja igual en vez de recargarse sin
// fin. Pasó de verdad y dejaba el cuadro en blanco.
async function cargarResumen(yaReintento = false) {
  let { data, error } = await sb
    .from("resumen_cuentas")
    .select("*")
    .eq("activa", true)
    // Las más activas arriba; las que nunca reportaron, al final.
    .order("dias_inactividad", { ascending: true, nullsFirst: false });

  if (error) {
    cuerpoResumen.innerHTML = `<tr><td colspan="15" class="error">${error.message}</td></tr>`;
    return;
  }

  // Pasado el límite de inactividad la cuenta ya está perdida: sale de la lista.
  data = data.filter((c) => (c.dias_inactividad ?? 0) <= 31);

  // Las de capital inversor tienen su propia tabla, con otros campos.
  data = data.filter((c) => !idsInversor.has(c.id));

  // Completar reglas es tarea del panel: el agente no escribe límites.
  let seCompletoAlgo = false;
  for (const c of data) {
    if (await completarReglas(c)) seCompletoAlgo = true;
  }
  if (seCompletoAlgo && !yaReintento) {
    cargarResumen(true);
    cargarCuentas();
    return;
  }

  cuerpoResumen.innerHTML = "";
  for (const c of data) {
    // Si la prop firm no exige un mínimo de días, no hay nada que comparar.
    const dias = c.dias_operados == null
      ? "-"
      : c.min_dias_trading == null
        ? "N.A."
        : `${c.dias_operados} / ${c.min_dias_trading}`;

    const inactiva = c.dias_inactividad;
    const claseInactiva = inactiva != null && c.dias_inactividad_max != null
      ? (inactiva >= c.dias_inactividad_max ? "negativo"
         : inactiva >= c.dias_inactividad_max * 0.7 ? "alerta-texto" : "")
      : "";

    // Verde mientras la cuenta siga reportando desde algún MT5 logueado.
    const segundos = c.visto_en
      ? (Date.now() - new Date(c.visto_en).getTime()) / 1000
      : null;
    const viva = segundos != null && segundos <= SEGUNDOS_SEÑAL_VIDA;

    // Una cuenta caída ya no está ni viva ni muerta por conexión: está fuera.
    const fallida = c.estado_cuenta === "failed";
    const claseEstado = fallida ? "muerta" : viva ? "on" : "off";
    const tituloEstado = fallida
      ? "Cuenta caída"
      : viva ? "Logueada en un MT5" : "No está en ningún MT5";

    const fila = document.createElement("tr");
    fila.innerHTML = `
      <td><span class="indicador ${claseEstado}" title="${tituloEstado}"></span></td>
      <td>${enlaceTerminos(c.prop_firm)}</td>
      <td class="col-plan"></td>
      <td class="col-fase"></td>
      <td class="col-metodo"></td>
      <td class="col-cuenta">#${c.login}</td>
      <td>${formatearEntero(c.saldo_inicial)}</td>
      <td>${formatearMoneda(c.saldo)}</td>
      <td>${dias}</td>
      <td class="${claseInactiva}">${inactiva ?? "-"}</td>
      <td>${textoIdeaTrade(c)}</td>
      <td><span class="estado-cuenta estado-${(c.estado_cuenta || "").replace(" ", "-")}">${c.estado_cuenta ?? "-"}</span></td>
      <td class="col-precio"></td>
      <td title="${tituloRetirado(c)}">${formatearDolares(retiroNeto(c))}</td>
      <td class="col-no-cobrado">${textoNoCobrado(c)}</td>
    `;
    fila.querySelector(".col-precio").appendChild(campoPrecio(c));
    fila.querySelector(".col-plan").appendChild(selectorDePlan(c));
    fila.querySelector(".col-fase").appendChild(selectorDeFase(c));
    fila.querySelector(".col-metodo").appendChild(
      selectorDeCuenta(c, "metodo", METODOS)
    );
    cuerpoResumen.appendChild(fila);
  }

  cuerpoResumen.appendChild(filaDeTotales());
  actualizarTituloResumen(data);
}

// ---------------------------------------------------------------
// Cuentas de capital inversor (desplegable aparte, campos propios)
// ---------------------------------------------------------------
// No son cuentas de fondeo: no hay prop firm, fase, objetivo ni precio de
// compra. Lo que se mira es cuánto capital entró, cuánto se sacó y cuánto
// se ganó con eso.

async function cargarInversor() {
  const { data, error } = await sb
    .from("resumen_inversor")
    .select("*")
    .eq("activa", true)
    .order("dias_inactividad", { ascending: true, nullsFirst: false });

  if (error) {
    // Todavía sin la vista creada: la sección no se muestra y la tabla de
    // fondeo sigue funcionando como siempre.
    seccionInversor.hidden = true;
    idsInversor = new Set();
    return;
  }

  idsInversor = new Set(data.map((c) => c.id));
  seccionInversor.hidden = data.length === 0;
  if (!data.length) return;

  cuerpoInversor.innerHTML = "";
  for (const c of data) {
    const segundos = c.visto_en
      ? (Date.now() - new Date(c.visto_en).getTime()) / 1000
      : null;
    const viva = segundos != null && segundos <= SEGUNDOS_SEÑAL_VIDA;

    const rendimiento = c.resultado != null && c.aportado
      ? (Number(c.resultado) / Number(c.aportado)) * 100
      : null;

    const fila = document.createElement("tr");
    fila.innerHTML = `
      <td><span class="indicador ${viva ? "on" : "off"}" title="${viva ? "Logueada en un MT5" : "No está en ningún MT5"}"></span></td>
      <td>${c.broker ?? "-"}</td>
      <td class="col-cuenta">#${c.login}</td>
      <td>${formatearDolares(c.aportado)}</td>
      <td>${formatearMoneda(c.saldo)}</td>
      <td class="${Number(c.flotante) < 0 ? "negativo" : "positivo"}">${formatearMoneda(c.flotante)}</td>
      <td class="${Number(c.resultado) < 0 ? "negativo" : "positivo"}">${formatearDolares(c.resultado)}</td>
      <td class="${rendimiento < 0 ? "negativo" : "positivo"}">${rendimiento == null ? "-" : rendimiento.toFixed(1) + "%"}</td>
      <td>${formatearDolares(c.retirado)}</td>
      <td>${c.dias_operados ?? "-"}</td>
      <td>${c.dias_inactividad ?? "-"}</td>
    `;
    cuerpoInversor.appendChild(fila);
  }

  const total = data.reduce((a, c) => a + (Number(c.resultado) || 0), 0);
  document.getElementById("inversor-titulo").innerHTML =
    `Capital inversor · ${data.length}` +
    ` · resultado <span class="${total < 0 ? "negativo" : "positivo"}">${formatearDolares(total)}</span>`;

}

async function cargarDrawdown() {
  const { data, error } = await sb.from("drawdown_cuenta").select("*");
  drawdownCache = error ? [] : data;
}

async function cargarActivos() {
  const { data, error } = await sb.from("resumen_activos").select("*");
  activosCache = error ? [] : data;
}

async function cargarBots() {
  const { data, error } = await sb.from("resumen_bots").select("*");
  botsCache = error ? [] : data;
}

// El nombre de la firma lleva a sus términos de contrato: lo que hay que
// revisar antes de configurar un robot en una cuenta de esa firma.
function enlaceTerminos(propFirm) {
  if (!propFirm) return "-";
  return `<a class="enlace-firma" href="terminos.html?firma=${encodeURIComponent(propFirm)}" title="Ver los términos de contrato de ${propFirm}">${propFirm}</a>`;
}

// Con la sección cerrada, el título tiene que decir lo esencial igual.
function actualizarTituloResumen(cuentas) {
  const resultado = balance.recuperado - balance.invertido;
  const caidas = cuentas.filter((c) => c.estado_cuenta === "failed").length;

  document.getElementById("resumen-titulo").innerHTML =
    `Cuentas de fondeo · ${cuentas.length}` +
    (caidas ? ` · ${caidas} caída${caidas > 1 ? "s" : ""}` : "") +
    ` · resultado <span class="${resultado < 0 ? "negativo" : "positivo"}">${formatearDolares(resultado)}</span>`;
}

// De lo retirado, la prop firm se queda con su parte: lo que vuelve es el
// porcentaje de reparto del plan.
function tituloRetirado(c) {
  const r = retirosCache.find((x) => x.cuenta_id === c.id);
  if (r && r.cobrado != null) {
    return `${r.solicitudes_cobradas} retiro${r.solicitudes_cobradas > 1 ? "s" : ""} cobrado${r.solicitudes_cobradas > 1 ? "s" : ""} · bruto ${formatearDolares(r.bruto_aprobado)}`;
  }
  return c.retiro_acumulado != null ? `Retiro bruto ${formatearDolares(c.retiro_acumulado)}` : "";
}

// Lo que pediste y no llegó a tu bolsillo, en una sola celda: las solicitudes
// rechazadas por un lado y la tajada de la prop firm por el otro. Son dos
// cosas distintas — una es plata que no vas a ver nunca, la otra es el precio
// de operar con ellos — pero las dos explican por qué cobraste menos de lo
// que ganaste.
function textoNoCobrado(c) {
  const r = retirosCache.find((x) => x.cuenta_id === c.id);
  if (!r) return "-";

  const rechazado = Number(r.rechazado) || 0;
  const firma = Number(r.se_queda_la_firma) || 0;
  if (!rechazado && !firma) return "-";

  const partes = [];
  if (rechazado) {
    partes.push(`<span class="negativo" title="Tu parte de ${r.solicitudes_rechazadas} solicitud${r.solicitudes_rechazadas > 1 ? "es" : ""} rechazada${r.solicitudes_rechazadas > 1 ? "s" : ""}: plata que ibas a cobrar y no llegó">${formatearDolares(rechazado)} rech.</span>`);
  }
  if (firma) {
    partes.push(`<span class="tenue" title="La parte del reparto que se queda la prop firm, sobre todo lo que pediste">${formatearDolares(firma)} firma</span>`);
  }
  return partes.join(" · ");
}

function retiroNeto(c) {
  // Si hay retiros cargados a mano, mandan ellos: traen el neto que la prop
  // firm pagó de verdad y saben cuáles salieron rechazados. El historial de
  // MT5 solo ve el dinero que entra y sale de la cuenta, y estas firmas
  // pagan por fuera.
  const r = retirosCache.find((x) => x.cuenta_id === c.id);
  if (r && r.cobrado != null) return Number(r.cobrado);

  if (c.retiro_acumulado == null) return null;
  const reparto = plantillaDe(c)?.reparto_pct ?? 100;
  return Number(c.retiro_acumulado) * reparto / 100;
}

function campoPrecio(c) {
  // Texto y no número: el precio se escribe una sola vez y no tiene por qué
  // tener flechas ni cambiar sin querer con la rueda del mouse.
  const input = document.createElement("input");
  input.type = "text";
  input.inputMode = "decimal";
  input.className = "campo-precio";
  input.value = c.precio_compra ?? "";
  input.placeholder = "-";

  input.addEventListener("change", async () => {
    const limpio = input.value.trim().replace(",", ".");
    const valor = limpio === "" ? null : Number(limpio);
    if (valor != null && Number.isNaN(valor)) {
      alert("El precio tiene que ser un número.");
      input.value = c.precio_compra ?? "";
      return;
    }
    const { error } = await sb.from("cuentas").update({ precio_compra: valor }).eq("id", c.id);
    if (error) {
      alert("No se pudo guardar el precio: " + error.message);
      return;
    }
    refrescar();
  });

  return input;
}

// El balance se calcula sobre TODAS las cuentas, no sobre las que están a la
// vista: si una se oculta por inactividad, lo que costó y lo que dejó sigue
// contando.
let balance = { invertido: 0, recuperado: 0 };

async function cargarRetiros() {
  const { data, error } = await sb.from("resumen_retiros").select("*");
  retirosCache = error ? [] : data;
}

async function cargarBalance() {
  const { data } = await sb.from("balance_financiero").select("*").limit(1);
  if (data?.[0]) {
    balance = {
      invertido: Number(data[0].invertido) || 0,
      recuperado: Number(data[0].recuperado) || 0,
    };
  }
}

function filaDeTotales() {
  const resultado = balance.recuperado - balance.invertido;

  const fila = document.createElement("tr");
  fila.className = "fila-total";
  fila.innerHTML = `
    <td colspan="12">
      Resultado de la operación
      <span class="${resultado < 0 ? "negativo" : "positivo"}">${formatearDolares(resultado)}</span>
    </td>
    <td>${formatearDolares(balance.invertido)}</td>
    <td>${formatearDolares(balance.recuperado)}</td>
    <td class="col-no-cobrado">${totalNoCobrado()}</td>
  `;
  return fila;
}

// Lo mismo de la columna, sumado sobre todas las cuentas.
function totalNoCobrado() {
  const suma = (campo) => retirosCache.reduce((t, r) => t + (Number(r[campo]) || 0), 0);
  const rechazado = suma("rechazado");
  const firma = suma("se_queda_la_firma");
  if (!rechazado && !firma) return "-";

  const partes = [];
  if (rechazado) partes.push(`<span class="negativo">${formatearDolares(rechazado)} rech.</span>`);
  if (firma) partes.push(`<span class="tenue">${formatearDolares(firma)} firma</span>`);
  return partes.join(" · ");
}

function plantillaDe(c) {
  return plantillasCache.find(
    (p) => p.prop_firm === c.prop_firm && p.plan === c.plan && p.fase === c.fase
  );
}

// Desplegable genérico para elegir plan o fase. Mientras no haya plantillas
// cargadas para esa prop firm, muestra el valor como texto.
function selectorDeCuenta(cuenta, campo, opciones) {
  if (!opciones.length) {
    const texto = document.createElement("span");
    texto.textContent = cuenta[campo] ?? "-";
    return texto;
  }

  const select = document.createElement("select");
  select.className = "select-fase";
  select.innerHTML = `<option value="">— elegir —</option>` +
    opciones.map((o) => `<option value="${o}">${o}</option>`).join("");
  select.value = cuenta[campo] ?? "";

  select.addEventListener("change", async () => {
    const { error } = await sb
      .from("cuentas")
      .update({ [campo]: select.value || null })
      .eq("id", cuenta.id);
    if (error) {
      alert(`No se pudo guardar: ${error.message}`);
      return;
    }
    refrescar();
  });

  return select;
}

function selectorDePlan(cuenta) {
  const planes = [...new Set(
    plantillasCache.filter((p) => p.prop_firm === cuenta.prop_firm).map((p) => p.plan)
  )].filter(Boolean);
  return selectorDeCuenta(cuenta, "plan", planes);
}

// Pérdida por operación que dispara una advertencia de la prop firm. Se
// muestra en dinero y en porcentaje: "600,00 | 1,2%".
function textoIdeaTrade(c) {
  if (c.trade_idea == null) return "-";
  const monto = formatearEntero(c.trade_idea);
  const pct = plantillaDe(c)?.trade_idea_pct;
  return pct != null ? `${monto} | ${String(pct).replace(".", ",")}%` : monto;
}

// Convierte los porcentajes de la prop firm en los límites en dinero de esta
// cuenta, y completa el tamaño con el depósito inicial que registró MT5. Solo
// rellena lo que esté vacío: nunca pisa un valor cargado a mano.
async function completarReglas(c) {
  if (!c.prop_firm || !c.fase) return false;

  const plantilla = plantillaDe(c);
  if (!plantilla) return false;

  const saldoInicial = c.saldo_inicial ?? c.deposito_inicial;
  if (!saldoInicial) return false;

  const cambios = {};
  if (c.saldo_inicial == null) cambios.saldo_inicial = saldoInicial;

  const enDinero = {
    perdida_diaria_max: plantilla.perdida_diaria_max_pct,
    drawdown_max: plantilla.drawdown_max_pct,
    objetivo_fase: plantilla.objetivo_fase_pct,
    trade_idea: plantilla.trade_idea_pct,
  };
  for (const [campo, pct] of Object.entries(enDinero)) {
    if (pct != null && c[campo] == null) {
      cambios[campo] = Number((saldoInicial * pct / 100).toFixed(2));
    }
  }
  for (const campo of ["min_dias_trading", "hora_reset", "zona_horaria", "drawdown_trailing"]) {
    // Solo los campos que la vista realmente trae. Si uno no viene en la
    // fila, no hay forma de saber si ya está puesto: se escribiría en cada
    // vuelta y la tabla se recargaría para siempre sin llegar a dibujarse.
    if (!(campo in c)) continue;
    if (plantilla[campo] != null && c[campo] == null) cambios[campo] = plantilla[campo];
  }

  if (!Object.keys(cambios).length) return false;

  cambios.cuenta_id = c.id;
  const { error } = await sb.from("reglas").upsert(cambios, { onConflict: "cuenta_id" });
  if (error) {
    console.warn("No se pudieron completar las reglas:", error.message);
    return false;
  }
  return true;
}

// La fase es lo único que MT5 no puede saber, así que se elige acá. Al
// guardarla, el panel aplica los límites de la plantilla que corresponda.
function selectorDeFase(cuenta) {
  // Las fases disponibles dependen del plan: no es lo mismo uno de 1 paso
  // que uno de 2.
  const fases = plantillasCache
    .filter((p) => p.prop_firm === cuenta.prop_firm && p.plan === cuenta.plan)
    .map((p) => p.fase);
  return selectorDeCuenta(cuenta, "fase", fases);
}

// ---------------------------------------------------------------
// Reporte descargable
// ---------------------------------------------------------------

// Excel en español espera punto y coma como separador y coma decimal.
function celda(v) {
  if (v == null) return "";
  if (typeof v === "number") return String(v.toFixed(2)).replace(".", ",");
  return `"${String(v).replace(/"/g, '""')}"`;
}

function aCsv(filas) {
  return filas.map((f) => f.map(celda).join(";")).join("\r\n");
}

document.getElementById("btn-reporte").addEventListener("click", async () => {
  // El histórico completo, incluidas las cuentas que ya no se muestran.
  const { data, error } = await sb.from("flujo_mensual").select("*");
  if (error) {
    alert("No se pudo generar el reporte: " + error.message);
    return;
  }

  const filas = [
    ["FLUJO MENSUAL POR TIPO DE OPERACIÓN"],
    ["Mes", "Tipo", "Gastos", "Ingresos", "Neto"],
  ];

  const porTipo = {};
  for (const m of data) {
    const g = Number(m.gastos) || 0;
    const i = Number(m.ingresos) || 0;
    const tipo = m.metodo || "Sin asignar";
    filas.push([m.mes, tipo, g, i, i - g]);

    porTipo[tipo] = porTipo[tipo] || { gastos: 0, ingresos: 0 };
    porTipo[tipo].gastos += g;
    porTipo[tipo].ingresos += i;
  }

  filas.push([], ["TOTALES POR TIPO"], ["Tipo", "Gastos", "Ingresos", "Neto"]);
  let gastos = 0, ingresos = 0;
  for (const [tipo, t] of Object.entries(porTipo)) {
    filas.push([tipo, t.gastos, t.ingresos, t.ingresos - t.gastos]);
    gastos += t.gastos;
    ingresos += t.ingresos;
  }
  filas.push(["Total", gastos, ingresos, ingresos - gastos]);

  // El BOM es lo que hace que Excel respete los acentos.
  const blob = new Blob(["﻿" + aCsv(filas)], { type: "text/csv;charset=utf-8" });
  const enlace = document.createElement("a");
  enlace.href = URL.createObjectURL(blob);
  enlace.download = `monitoreo-mt5-${new Date().toISOString().slice(0, 10)}.csv`;
  enlace.click();
  URL.revokeObjectURL(enlace.href);
});

// ---------------------------------------------------------------
// Plantillas de reglas por prop firm + fase
// ---------------------------------------------------------------

async function cargarPlantillas() {
  const { data, error } = await sb
    .from("reglas_plantillas")
    .select("*")
    .order("prop_firm")
    .order("plan")
    .order("fase");

  if (error) {
    cuerpoPlantillas.innerHTML = `<tr><td colspan="10" class="error">Error: ${error.message}</td></tr>`;
    return;
  }

  plantillasCache = data;
  renderizarPlantillas();
}

function renderizarPlantillas() {
  cuerpoPlantillas.innerHTML = "";
  for (const p of plantillasCache) {
    const fila = document.createElement("tr");
    fila.innerHTML = `
      <td>${p.prop_firm}</td>
      <td>${p.plan ?? "-"}</td>
      <td>${p.fase}</td>
      <td>${formatearPct(p.perdida_diaria_max_pct)}</td>
      <td>${formatearPct(p.drawdown_max_pct)}</td>
      <td>${formatearPct(p.objetivo_fase_pct)}</td>
      <td>${p.min_dias_trading ?? "-"}</td>
      <td>${formatearPct(p.trade_idea_pct)}</td>
      <td>${p.hora_reset ?? "-"} ${p.zona_horaria ?? ""}</td>
      <td><button type="button" class="btn-borrar-plantilla">Borrar</button></td>
    `;
    fila.querySelector(".btn-borrar-plantilla").addEventListener("click", () => borrarPlantilla(p.id));
    cuerpoPlantillas.appendChild(fila);
  }
}

formPlantilla.addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const datos = {};
  for (const campo of ["prop_firm", "plan", "fase", "perdida_diaria_max_pct", "drawdown_max_pct", "objetivo_fase_pct", "min_dias_trading", "trade_idea_pct", "hora_reset", "zona_horaria", "fuente_url"]) {
    const valor = form.elements[campo].value;
    datos[campo] = valor === "" ? null : valor;
  }

  const { error } = await sb.from("reglas_plantillas").upsert(datos, { onConflict: "prop_firm,plan,fase" });
  if (error) {
    alert("No se pudo guardar la plantilla: " + error.message);
    return;
  }
  form.reset();
  form.elements.zona_horaria.value = "UTC";
  await cargarPlantillas();
});

async function borrarPlantilla(id) {
  if (!confirm("¿Borrar esta plantilla?")) return;
  const { error } = await sb.from("reglas_plantillas").delete().eq("id", id);
  if (error) {
    alert("No se pudo borrar: " + error.message);
    return;
  }
  await cargarPlantillas();
}

// ---------------------------------------------------------------
// Formato
// ---------------------------------------------------------------

function ponerMetrica(nodo, selector, valor, coloreable) {
  const el = nodo.querySelector(selector);
  el.textContent = formatearMoneda(valor);
  if (coloreable && valor != null) {
    el.classList.add(valor < 0 ? "negativo" : "positivo");
  }
}

function formatearMoneda(v) {
  if (v == null) return "-";
  return Number(v).toLocaleString("es", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatearEntero(v) {
  if (v == null) return "-";
  return Number(v).toLocaleString("es", { maximumFractionDigits: 0 });
}

// Solo para lo que entra y sale de tu bolsillo: precios pagados y retiros.
// El signo va antes del símbolo ("-$1.234"), no entre medio.
function formatearDolares(v) {
  if (v == null) return "-";
  const n = Number(v);
  return `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("es", { maximumFractionDigits: 0 })}`;
}

function formatearPct(v) {
  if (v == null) return "-";
  return `${v}%`;
}

// ---------------------------------------------------------------
// Arranque
// ---------------------------------------------------------------

(async () => {
  const { data: { session } } = await sb.auth.getSession();
  if (session) mostrarPanel();
  else mostrarLogin();
})();
