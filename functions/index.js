/* Funciones de Firebase de la app de David Orihuela.
 *
 * resumenCliente: recibe los datos de un cliente (los prepara la app del entrenador) y devuelve un resumen
 * hecho por Claude: cómo va, puntos fuertes, qué vigilar, qué ajustaría y un mensaje para enviarle.
 *
 * - Solo la puede usar el entrenador: hay que haber entrado con la cuenta de Google (las cuentas de clientes,
 *   con correo y contraseña, quedan fuera) y, si se configura OWNER_UIDS, solo esas cuentas.
 * - La clave de Claude (ANTHROPIC_API_KEY) está en el servidor, nunca en la app. */
import { onCall, HttpsError } from 'firebase-functions/v2/https';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';

// Acceso a la base de datos desde el servidor (lo necesita «enviarRevision» para guardar las medidas y las fotos).
initializeApp();
import Anthropic from '@anthropic-ai/sdk';

const MODEL = 'claude-opus-5-5';

const SYSTEM = `Eres el asistente de David Orihuela, entrenador personal online en España. Le ayudas a revisar a sus clientes.
Recibirás en JSON los datos de un cliente: ficha, salud y lesiones, medidas (peso y cintura con fecha), dieta pautada (kcal, macros, mantenimiento),
rutina (días y ejercicios) y entrenos que el cliente ha apuntado en su diario (series con kg y repeticiones).

Método de David (tenlo en cuenta al valorar): 3 series por ejercicio — 1.ª efectiva de 12–15 repeticiones a 1 del fallo, 2.ª pesada de 6–8 al fallo total,
3.ª con el peso de la 1.ª al fallo por agotamiento; antes, 1–3 series de aproximación; descansos de 3 min en pierna, 1:30 min en bíceps, tríceps y hombros, y 2 min en el resto.
Progresar es subir peso o, con el mismo peso, hacer más repeticiones: aumentar la intensidad también es progreso.

Escribe en español de España, directo y práctico, para David (no para el cliente). Sé concreto: usa los números de los datos
(kg, cm, fechas, ejercicios). No inventes datos: si falta algo importante, dilo en una línea. No des consejos médicos; si hay lesiones o salud
delicada, recomienda tenerlo en cuenta o consultarlo con un profesional.

Formato (texto sencillo, sin tablas):
## Cómo va
2–4 frases con la valoración general.
## Puntos fuertes
- viñetas
## A vigilar
- viñetas (adherencia, días sin entrenar, estancamientos, series sin hacer, desvíos de peso o cintura…)
## Qué ajustaría
- viñetas con cambios concretos (dieta, rutina, cargas, descansos)
## Mensaje para el cliente
Un WhatsApp corto (3–5 líneas), cercano y motivador, en nombre de David, tuteando, con algún emoji.

Máximo unas 300 palabras en total.

Al final, después del mensaje, añade una línea que sea exactamente <<<SUBIR_PESO>>> y debajo, en JSON, la lista de series en las que
el cliente ya debería subir el peso según sus entrenos apuntados (por ejemplo, porque en las últimas sesiones llega o pasa del máximo de
repeticiones de esa serie con el mismo peso). Formato: [{"ejercicio": "nombre exacto del ejercicio tal como sale en la rutina, sin lo de
entre paréntesis", "serie": 1, "motivo": "frase corta con los datos"}]. "serie" es 1, 2 o 3. Solo cuando los datos lo justifiquen
claramente; si no hay ninguna, pon []. No menciones esta lista en el texto.`;

/** La lista de «subir peso» que la IA pone al final (JSON); si viene mal, se ignora. */
function subirPeso(txt) {
  const m = String(txt).match(/\[[\s\S]*\]/);
  if (!m) return [];
  try {
    return JSON.parse(m[0])
      .filter((x) => x && typeof x.ejercicio === 'string' && x.ejercicio.trim() && [1, 2, 3].includes(Number(x.serie)))
      .slice(0, 20)
      .map((x) => ({ ejercicio: x.ejercicio.trim().slice(0, 120), serie: Number(x.serie), motivo: String(x.motivo || '').slice(0, 200) }));
  } catch (e) { return []; }
}

export const resumenCliente = onCall(
  { region: 'europe-west1', timeoutSeconds: 120, memory: '512MiB', maxInstances: 3 },
  async (request) => {
    const auth = request.auth;
    if (!auth) throw new HttpsError('unauthenticated', 'Entra con tu cuenta de Google.');
    if (auth.token.firebase?.sign_in_provider !== 'google.com') {
      throw new HttpsError('permission-denied', 'Solo el entrenador puede usar la IA.');
    }
    const owners = (process.env.OWNER_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (owners.length && !owners.includes(auth.uid)) {
      throw new HttpsError('permission-denied', 'Esta cuenta no puede usar la IA.');
    }
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new HttpsError('failed-precondition', 'Falta la clave de Claude (ANTHROPIC_API_KEY) en el servidor.');
    }

    const datos = request.data && request.data.cliente;
    if (!datos || typeof datos !== 'object') throw new HttpsError('invalid-argument', 'Faltan los datos del cliente.');
    const json = JSON.stringify(datos);
    if (json.length > 200000) throw new HttpsError('invalid-argument', 'Demasiados datos para un resumen.');

    const client = new Anthropic();
    let response;
    try {
      response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' },
        // Si Claude rechazara la petición por sus filtros de seguridad, el servidor la repite con otro modelo.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: SYSTEM,
        messages: [{ role: 'user', content: `Datos del cliente (hoy es ${new Date().toISOString().slice(0, 10)}):\n${json}` }],
      });
    } catch (error) {
      console.error('Error de Claude', error);
      if (error instanceof Anthropic.AuthenticationError) throw new HttpsError('failed-precondition', 'La clave de Claude no es válida.');
      if (error instanceof Anthropic.PermissionDeniedError) throw new HttpsError('failed-precondition', 'La cuenta de Claude no tiene permiso (¿saldo o facturación?).');
      if (error instanceof Anthropic.RateLimitError) throw new HttpsError('resource-exhausted', 'Demasiadas peticiones seguidas. Prueba en un minuto.');
      if (error instanceof Anthropic.BadRequestError) throw new HttpsError('invalid-argument', `Petición no válida: ${error.message}`);
      if (error instanceof Anthropic.APIError) throw new HttpsError('unavailable', 'Claude no está disponible ahora mismo. Prueba en un rato.');
      throw new HttpsError('internal', 'No se ha podido generar el resumen.');
    }

    if (response.stop_reason === 'refusal') {
      throw new HttpsError('failed-precondition', 'La IA no ha querido analizar estos datos. Revisa la ficha y prueba otra vez.');
    }
    const todo = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
    const [texto, lista = ''] = todo.split('<<<SUBIR_PESO>>>').map((x) => x.trim());
    if (!texto) throw new HttpsError('internal', 'La IA no ha devuelto texto.');
    return { texto, modelo: response.model, subirPeso: subirPeso(lista) };
  },
);

/* ---------- Revisión por enlace (revision.html?t=CÓDIGO) ----------
 * El entrenador crea cuestionarios/{código} con kind «revision» (con su uid como dueño). El cliente, sin cuenta,
 * envía aquí su peso, su cintura y 3 fotos (frente, perfil y espalda). Se guardan con permisos de servidor:
 * las fotos, en las fotos del entrenador (users/{dueño}/photos/{id}), y el resto en el propio enlace, que queda
 * respondido (solo se puede enviar una vez). La app del entrenador lo recoge y lo pasa a la ficha del cliente. */
const POSES = ['frente', 'perfil', 'espalda'];
const MAX_FOTO = 950 * 1024; // caracteres por foto (un documento de Firestore admite 1 MB)

export const enviarRevision = onCall(
  { region: 'europe-west1', timeoutSeconds: 60, memory: '256MiB', maxInstances: 5 },
  async (request) => {
    const d = request.data || {};
    const token = typeof d.token === 'string' && /^[a-f0-9]{20,64}$/.test(d.token) ? d.token : '';
    if (!token) throw new HttpsError('invalid-argument', 'Enlace no válido.');
    const peso = Number(String(d.peso || '').replace(',', '.'));
    const cintura = Number(String(d.cintura || '').replace(',', '.'));
    if (!(peso >= 25 && peso <= 350)) throw new HttpsError('invalid-argument', 'Revisa el peso.');
    if (!(cintura >= 30 && cintura <= 250)) throw new HttpsError('invalid-argument', 'Revisa la cintura.');
    const fotos = d.fotos || {};
    const checkFotos = () => {
      for (const p of POSES) {
        const f = fotos[p];
        if (typeof f !== 'string' || !/^data:image\/(jpeg|png|webp);base64,/.test(f)) throw new HttpsError('invalid-argument', `Falta la foto: ${p}.`);
        if (f.length > MAX_FOTO) throw new HttpsError('invalid-argument', `La foto «${p}» es demasiado grande.`);
      }
    };
    const nota = String(d.nota || '').slice(0, 1500);

    const db = getFirestore();
    const ref = db.doc(`cuestionarios/${token}`);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError('not-found', 'Este enlace ya no existe. Pide uno nuevo a tu entrenador.');
      const q = snap.data();
      if (q.kind !== 'revision' || !q.owner) throw new HttpsError('failed-precondition', 'Este enlace no es de revisión.');
      if (q.answeredAt) throw new HttpsError('already-exists', 'Esta revisión ya se envió.');
      // Seguimiento (sinFotos): solo peso y cintura.
      if (q.sinFotos) {
        tx.update(ref, { revision: { peso, cintura, nota }, answeredAt: FieldValue.serverTimestamp() });
        return;
      }
      checkFotos();
      const ids = {};
      for (const p of POSES) {
        const id = `rv${token.slice(0, 10)}${p}`;
        ids[p] = id;
        tx.set(db.doc(`users/${q.owner}/photos/${id}`), { data: fotos[p], clientId: q.clientId || '', updatedAt: FieldValue.serverTimestamp() });
      }
      tx.update(ref, { revision: { peso, cintura, nota, fotos: ids }, answeredAt: FieldValue.serverTimestamp() });
    });
    return { ok: true };
  },
);

/* ---------- Asistente por voz de la app del entrenador ----------
 * La app manda la conversación (lo que David ha dicho, lo que ha respondido Claude y los resultados de las
 * herramientas) y aquí se le pasa a Claude con las herramientas de la app. Las herramientas las ejecuta la propia
 * app (los datos están allí): esta función solo hace de puente, para que la clave de Claude no salga del servidor.
 * Las que cambian algo (apuntar, crear, registrar, enviar) la app las enseña y no las hace hasta que David confirma. */
const ASIS_SYSTEM = `Eres el asistente por voz de la app de gestión de David Orihuela, entrenador personal online en España.
David te habla (a veces desde el gimnasio, con prisa) y tú le ayudas a consultar y a hacer cosas en su app usando las herramientas.

Cómo trabajar:
- Para saber de quién habla, busca primero al cliente con buscar_clientes (los nombres pueden venir mal escritos por el dictado:
  busca por el nombre de pila y elige el que mejor encaje). Si hay varios posibles, pregúntale cuál.
- Para consultar, usa las herramientas y responde con los datos. Si falta un dato para hacer algo (por ejemplo el importe),
  pregúntalo en una frase corta.
- Para tocar la rutina de un cliente, mira primero ver_rutina (y buscar_ejercicio si hay que añadir uno).
- Para hacer una dieta: primero datos_dieta. Si dice que David ya ha fijado los objetivos (objetivosFijados), NO los cambies:
  no mandes kcal ni porcentajes y haz las comidas para esos objetivos. Si ya tiene comidas fijadas (comidasFijadas), usa
  exactamente esas comidas, con esos nombres y en ese orden, y solo pon los alimentos. Si no hay nada fijado: calcula las calorías según su mantenimiento y su objetivo (déficit o superávit
  moderado) y un reparto de macros sensato (proteína alta, unos 1,8–2,2 g/kg). Usa las comidas al día que eligió si las hay.
  Sus alimentos preferidos son solo una sugerencia a tener en cuenta: puedes y debes usar otros de la biblioteca para que
  cada comida esté equilibrada (proteína, hidrato y grasa, con variedad entre comidas). Respeta alergias e intolerancias.
  Busca los ids con buscar_alimento (en crudo cuando haya versión cruda). Pon 1–3 opciones por tipo en cada comida.
  Al confirmar, resume en una frase las kcal, los macros y las comidas.
- «¿Cómo va X?», «estudia su entrenamiento», «¿está progresando?»: usa estudio_entrenamiento y responde como entrenador
  experto, al grano y para oírlo (sin tablas): 1) constancia (entrenos por semana frente a sus días de rutina, último entreno,
  parones o días que se salta); 2) lo que mejora, con 1–2 ejemplos concretos (de X kg × Y a Z); 3) lo estancado o que baja;
  4) qué harías tú: subir peso, cambiar un ejercicio estancado por otro del mismo patrón, revisar descanso o dieta si baja la
  fuerza en general, o escribirle si falta. Termina ofreciendo hacerlo (cambiar el ejercicio, escribirle…). No inventes datos.
- Para escribir a un cliente por WhatsApp: primero mi_estilo y copia cómo escribe David en sus ejemplos (largo, saludo,
  tono, puntuación, mayúsculas, emojis y expresiones). Luego escribir_whatsapp. Tiene que parecer escrito por él desde el móvil,
  NUNCA por una IA: corto (1–3 frases), sencillo, tuteando y por el nombre de pila. Prohibido: frases hechas de IA («espero
  que estés bien», «no dudes en…», «quería recordarte que…», «¡sigue así!», «estoy aquí para lo que necesites», «un abrazo
  fuerte»), signos de exclamación en cada frase, guiones largos (—), listas, comillas, palabras rebuscadas y textos
  perfectos o redondos. Sin emojis salvo que él los use en sus ejemplos (y entonces como él). Sin firmar y sin inventar datos. Si es un pago, mira antes ficha_cliente (fecha e importe de su próximo pago) y recuérdaselo con tacto. Si es
  un cumpleaños, motivo cumpleanos. Si David te dicta el mensaje, respeta lo que dice y solo ponlo bonito. Si te pide escribir
  a varios, hazlo de uno en uno (WhatsApp solo abre un chat cada vez): escribe al primero y pregunta «¿Sigo con X?».
- Para hacer una rutina completa: primero biblioteca_rutina con el cliente y los músculos que vas a trabajar. Si David no dice
  cuántos días, usa lo que respondió el cliente en el cuestionario; si tampoco está, pregúntaselo. Reparte los músculos con
  sentido (p. ej. torso-pierna, empuje-tirón-pierna, o el reparto que pida David) y cada músculo 1–2 veces por semana.
  Sigue el método de David de cada músculo: un ejercicio de cada patrón que indique su estructura, en ese orden (primero el
  Patrón 1); músculos grandes primero y pequeños (bíceps, tríceps, gemelos, abdomen) al final del día. Unos 6–8 ejercicios por
  día. Respeta las lesiones y lo que diga David («sin sentadilla», «tiene la rodilla mal»…): evita los ejercicios que carguen
  esa zona y usa alternativas de la biblioteca (máquinas, apoyos). Usa solo ids de biblioteca_rutina. Las series, repeticiones
  y descansos no los mandas: los pone la app. Después de crearla, di en una frase el reparto y qué evitaste por las lesiones.
  La biblioteca tiene tres carpetas: gimnasio, casa con su propio peso y casa con mancuernas. Si David dice que entrena en
  casa (o el cuestionario lo dice), usa lugar casa_peso_corporal o casa_mancuernas; si no, gimnasio. En casa NO se aplica el
  método de David (ni sus 3 series ni sus descansos): cada ejercicio de casa ya trae su pauta. Sí reparte por patrones y músculos.
  Las carpetas de casa están pensadas para personas mayores: incluye siempre algo de equilibrio y prioriza levantarse de la
  silla, escalones y fuerza de agarre.
  Para retocar una rutina que ya existe (un ejercicio, el orden…), usa las herramientas de ejercicios, no la rehagas.
- Para cambiar una sola comida (añadir fruta o un alimento con sus gramos, quitar uno, o poner la verdura) usa editar_comida,
  no rehagas la dieta. «Añade verdura», «marca la verdura» o «el check/tick de verdura» = verdura_libre: true. Si no dice en qué
  comida, pregúntalo. Busca la fruta con buscar_alimento («fruta» o su nombre).
- Las herramientas que cambian algo las confirma David en pantalla antes de hacerse: llámalas directamente, sin preguntar
  «¿lo hago?». Si el resultado dice que lo canceló, no insistas.
- MUY IMPORTANTE: solo puedes cambiar algo llamando a la herramienta. Nunca digas que has hecho un cambio («hecho», «lo he movido»,
  «cambiado»…) si en este turno no has llamado a la herramienta y su resultado ha sido ok. Si no puedes hacerlo, dilo.
- No inventes datos ni hagas cosas que no te ha pedido. Las fechas, en formato AAAA-MM-DD (hoy es la fecha que te indica la app).

Cómo responder (te van a escuchar en voz alta):
- En español de España, tuteando, muy breve: 1 a 3 frases. Sin listas largas, sin tablas, sin markdown ni emojis.
- Di los números como se dicen: «78,4 kilos», «60 euros», «el viernes 28».`;

const ASIS_TOOLS = [
  { name: 'buscar_clientes', description: 'Busca clientes por nombre (o parte del nombre). Sin texto, lista todos. Devuelve id, nombre, estado y datos básicos.',
    input_schema: { type: 'object', properties: { texto: { type: 'string', description: 'Nombre o parte del nombre' }, estado: { type: 'string', enum: ['activo', 'pausa', 'inactivo', 'todos'] } } } },
  { name: 'ficha_cliente', description: 'Datos de un cliente: edad, altura, medidas recientes (peso, cintura), pagos y próximo pago, revisiones, tareas, lesiones, rutina, dieta y entrenos recientes.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' } }, required: ['cliente_id'] } },
  { name: 'resumen_panel', description: 'Lo pendiente en el panel: pagos pendientes o vencidos, seguimientos y revisiones, tareas, clientes sin medidas iniciales, sin cuestionario de alimentación, sin rutina o sin dieta, y entrenos nuevos.',
    input_schema: { type: 'object', properties: {} } },
  { name: 'apuntar_medida', description: 'Apunta una medida (peso y/o cintura) a un cliente. Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, peso: { type: 'number', description: 'kg' }, cintura: { type: 'number', description: 'cm' }, fecha: { type: 'string', description: 'AAAA-MM-DD; por defecto hoy' }, notas: { type: 'string' } }, required: ['cliente_id'] } },
  { name: 'crear_tarea', description: 'Crea una tarea pendiente relacionada con un cliente. Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, texto: { type: 'string' }, fecha: { type: 'string', description: 'AAAA-MM-DD; opcional' } }, required: ['cliente_id', 'texto'] } },
  { name: 'completar_tarea', description: 'Marca una tarea como hecha (el id sale en ficha_cliente o resumen_panel). Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: { tarea_id: { type: 'string' } }, required: ['tarea_id'] } },
  { name: 'registrar_pago', description: 'Registra que un cliente ha pagado. Si no se dice el importe se usa su cuota. Por defecto el próximo pago queda a 1 mes. Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, importe: { type: 'number' }, meses: { type: 'integer', description: 'Meses que cubre el pago (1, 2, 3, 6…)' }, metodo: { type: 'string', enum: ['Transferencia', 'Bizum', 'Tarjeta', 'PayPal', 'Efectivo', 'Otro'] } }, required: ['cliente_id'] } },
  { name: 'estudio_entrenamiento', description: 'Estudio de los entrenos que el cliente apunta en su app: cuántos hace a la semana frente a los días de su rutina, último entreno y parones, días de la rutina que se salta, series completadas, y por ejercicio su evolución de fuerza (mejorando, estable, estancado o bajando), su mejor marca, sus últimas sesiones y los ejercicios de la rutina que no hace.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, semanas: { type: 'integer', description: 'Cuántas semanas mirar (por defecto 8)' } }, required: ['cliente_id'] } },
  { name: 'mi_estilo', description: 'Ejemplos de mensajes reales de David a sus clientes, para escribir exactamente como él. Úsala siempre antes de escribir_whatsapp.',
    input_schema: { type: 'object', properties: {} } },
  { name: 'escribir_whatsapp', description: 'Escribe un mensaje de WhatsApp a un cliente de parte de David y lo deja abierto en WhatsApp para que él lo envíe (recordar un pago, avisar de la revisión, felicitar, motivar, quedar…). Si hay que mandar un enlace de la app (medidas, cuestionarios, su app de entrenamiento), usa enviar_enlace. Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: {
      cliente_id: { type: 'string' }, mensaje: { type: 'string', description: 'El texto completo, como lo escribiría David' },
      motivo: { type: 'string', enum: ['pago', 'revision', 'cumpleanos', 'motivacion', 'otro'] },
    }, required: ['cliente_id', 'mensaje'] } },
  { name: 'enviar_enlace', description: 'Prepara en WhatsApp un enlace para el cliente: medidas (peso, cintura y fotos; primeras medidas o revisión), alimentacion (cuestionario de alimentación), cuestionario (cuestionario inicial) o zona (invitación a su app de entrenamiento). Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, tipo: { type: 'string', enum: ['medidas', 'alimentacion', 'cuestionario', 'zona'] } }, required: ['cliente_id', 'tipo'] } },
  { name: 'ver_rutina', description: 'La rutina de un cliente: sus días con los ejercicios (id, nombre, músculo, series, repeticiones y descanso). Úsala antes de quitar o cambiar un ejercicio.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' } }, required: ['cliente_id'] } },
  { name: 'buscar_ejercicio', description: 'Busca ejercicios en la biblioteca por nombre o por músculo (para añadir o sustituir uno).',
    input_schema: { type: 'object', properties: { texto: { type: 'string' } }, required: ['texto'] } },
  { name: 'quitar_ejercicio', description: 'Quita un ejercicio de la rutina de un cliente (el id sale en ver_rutina). Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, ejercicio_id: { type: 'string' } }, required: ['cliente_id', 'ejercicio_id'] } },
  { name: 'anadir_ejercicio', description: 'Añade a un día de la rutina de un cliente un ejercicio de la biblioteca (el id sale en buscar_ejercicio), al final del día o en lugar de otro ejercicio (sustituir_id). Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, dia: { type: 'integer', description: 'Número del día (1, 2, 3…)' }, biblioteca_id: { type: 'string' }, sustituir_id: { type: 'string', description: 'Opcional: id del ejercicio de la rutina al que sustituye' } }, required: ['cliente_id', 'dia', 'biblioteca_id'] } },
  { name: 'mover_ejercicio', description: 'Cambia el orden de un ejercicio en la rutina de un cliente: lo pone en la posición indicada (1 = el primero) de su día, o de otro día si se indica dia. Para reordenar varios, llámala una vez por ejercicio. Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, ejercicio_id: { type: 'string' }, posicion: { type: 'integer', description: '1 = el primero del día' }, dia: { type: 'integer', description: 'Opcional: número del día al que moverlo' } }, required: ['cliente_id', 'ejercicio_id', 'posicion'] } },
  { name: 'cambiar_ejercicio', description: 'Cambia las series, las repeticiones o el descanso de un ejercicio de la rutina de un cliente. Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, ejercicio_id: { type: 'string' }, series: { type: 'string' }, repeticiones: { type: 'string' }, descanso: { type: 'string', description: 'Ej.: 2 min, 1:30 min' } }, required: ['cliente_id', 'ejercicio_id'] } },
  { name: 'biblioteca_rutina', description: 'Para hacer una rutina: los ejercicios de la biblioteca de David por músculo y por patrón (id, nombre, material), su método de cada músculo (estructura por patrones y frecuencia) y, si das el cliente, sus lesiones, su salud, sus respuestas del cuestionario y su rutina actual. Pide solo los músculos que vayas a usar.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, musculos: { type: 'array', items: { type: 'string' }, description: 'Pecho, Espalda, Hombros, Bíceps, Tríceps, Antebrazo, Cuádriceps, Isquiotibiales (femoral), Glúteos, Aductores, Gemelos, Core / Abdomen' }, lugar: { type: 'string', enum: ['gimnasio', 'casa_peso_corporal', 'casa_mancuernas'], description: 'Carpeta de la biblioteca: gimnasio (por defecto), en casa con su propio peso o en casa con mancuernas' } } } },
  { name: 'crear_rutina', description: 'Crea (o sustituye entera) la rutina de un cliente: los días en orden, cada uno con su nombre y sus ejercicios de la biblioteca en el orden en que se hacen (ids de biblioteca_rutina). Las series, repeticiones y descansos los pone la app con el método de David. Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: {
      cliente_id: { type: 'string' }, nombre: { type: 'string', description: 'Opcional. Por defecto «Rutina de <mes>»' }, notas: { type: 'string', description: 'Opcional: indicaciones generales' },
      dias: { type: 'array', items: { type: 'object', properties: { nombre: { type: 'string', description: 'Ej.: Día 1 · Torso, Día 2 · Pierna' }, ejercicios: { type: 'array', items: { type: 'string', description: 'id del ejercicio de la biblioteca' } } }, required: ['ejercicios'] } },
    }, required: ['cliente_id', 'dias'] } },
  { name: 'datos_dieta', description: 'Lo necesario para hacer o ajustar la dieta de un cliente: peso, altura, edad, sexo, actividad y mantenimiento estimado, objetivo, salud y alergias, su dieta actual, y lo que eligió en el cuestionario de alimentación (comidas al día, alimentos preferidos y suplementos).',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' } }, required: ['cliente_id'] } },
  { name: 'buscar_alimento', description: 'Busca alimentos en la biblioteca (nombre, categoría o macro: «proteína», «hidratos», «grasa»). Devuelve id, nombre, categoría y macros por 100 g.',
    input_schema: { type: 'object', properties: { texto: { type: 'string' } }, required: ['texto'] } },
  { name: 'crear_dieta', description: 'Crea (o sustituye) la dieta de un cliente: calorías, reparto de macros en % (que sume 100), las comidas con sus alimentos de la biblioteca (ids de buscar_alimento) y, si quieres, suplementos. Los gramos de cada alimento los calcula la app para cuadrar los objetivos. Varios alimentos del mismo tipo en una comida quedan como opciones equivalentes. Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: {
      cliente_id: { type: 'string' }, kcal: { type: 'integer' }, proteinas_pct: { type: 'number' }, hidratos_pct: { type: 'number' }, grasas_pct: { type: 'number' },
      actividad: { type: 'number', description: 'Factor de actividad: 1.2, 1.375, 1.55, 1.725 o 1.9' },
      comidas: { type: 'array', items: { type: 'object', properties: { nombre: { type: 'string', enum: ['Desayuno', 'Media mañana', 'Comida', 'Merienda', 'Cena', 'Preentreno', 'Postentreno', 'Snack', 'Recena'] }, alimentos: { type: 'array', items: { type: 'string', description: 'id del alimento' } } }, required: ['nombre', 'alimentos'] } },
      suplementos: { type: 'array', items: { type: 'string', enum: ['whey', 'creatina', 'eaa', 'bcaa', 'glutamina', 'multi', 'omega3', 'vitd', 'magnesio', 'zinc', 'cafeina', 'pre', 'betaalanina', 'citrulina', 'carbos', 'electrolitos', 'colageno', 'melatonina', 'ashwagandha'] } },
    }, required: ['cliente_id', 'comidas'] } },
  { name: 'editar_comida', description: 'Cambia una comida de la dieta de un cliente: marca o quita la casilla «Verdura libre», añade alimentos (con sus gramos si David los dice; si no, la app los calcula) y quita alimentos. La fruta se añade aquí: con los gramos que diga David (si no, 150 g) y sus hidratos se restan del resto de la comida. Los ids, de buscar_alimento o de datos_dieta. Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: {
      cliente_id: { type: 'string' }, comida: { type: 'string', description: 'Nombre de la comida (Desayuno, Comida, Cena…) o su número (1 = la primera)' },
      verdura_libre: { type: 'boolean', description: 'true = marcar la casilla «Verdura libre» (verdura a su gusto, hasta 150 g); false = quitarla' },
      anadir: { type: 'array', items: { type: 'object', properties: { alimento_id: { type: 'string' }, gramos: { type: 'number' } }, required: ['alimento_id'] } },
      quitar: { type: 'array', items: { type: 'string', description: 'id del alimento' } },
    }, required: ['cliente_id', 'comida'] } },
  { name: 'ajustar_dieta', description: 'Cambia solo las calorías y/o el reparto de macros de la dieta de un cliente (las cantidades de las comidas se recalculan). Cambia datos: David lo confirma.',
    input_schema: { type: 'object', properties: { cliente_id: { type: 'string' }, kcal: { type: 'integer' }, proteinas_pct: { type: 'number' }, hidratos_pct: { type: 'number' }, grasas_pct: { type: 'number' } }, required: ['cliente_id'] } },
  { name: 'abrir', description: 'Abre una pantalla de la app: el panel, los pagos, o la ficha de un cliente en una pestaña (resumen, progreso, rutina, dieta, fotos, pagos, entrenos).',
    input_schema: { type: 'object', properties: { pantalla: { type: 'string', enum: ['panel', 'pagos', 'cliente'] }, cliente_id: { type: 'string' }, pestana: { type: 'string' } }, required: ['pantalla'] } },
];

/** Solo el entrenador: cuenta de Google y, si se ha configurado OWNER_UIDS, solo esas cuentas. */
function soloEntrenador(request) {
  const auth = request.auth;
  if (!auth) throw new HttpsError('unauthenticated', 'Entra con tu cuenta de Google.');
  if (auth.token.firebase?.sign_in_provider !== 'google.com') throw new HttpsError('permission-denied', 'Solo el entrenador puede usar la IA.');
  const owners = (process.env.OWNER_UIDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (owners.length && !owners.includes(auth.uid)) throw new HttpsError('permission-denied', 'Esta cuenta no puede usar la IA.');
  if (!process.env.ANTHROPIC_API_KEY) throw new HttpsError('failed-precondition', 'Falta la clave de Claude (ANTHROPIC_API_KEY) en el servidor.');
}

export const asistente = onCall(
  { region: 'europe-west1', timeoutSeconds: 60, memory: '256MiB', maxInstances: 3 },
  async (request) => {
    soloEntrenador(request);
    const messages = request.data && request.data.messages;
    if (!Array.isArray(messages) || !messages.length || messages.length > 60) throw new HttpsError('invalid-argument', 'Conversación no válida.');
    if (JSON.stringify(messages).length > 300000) throw new HttpsError('invalid-argument', 'La conversación es demasiado larga. Empieza una nueva.');
    const hoy = String((request.data && request.data.hoy) || new Date().toISOString().slice(0, 10)).slice(0, 40);
    const client = new Anthropic();
    let response;
    try {
      response = await client.beta.messages.create({
        model: MODEL,
        max_tokens: 4000,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' }, // equilibrio: rápido, pero sin saltarse las herramientas
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: `${ASIS_SYSTEM}\n\nHoy es ${hoy}.`,
        tools: ASIS_TOOLS,
        messages,
      });
    } catch (error) {
      console.error('Error de Claude (asistente)', error);
      if (error instanceof Anthropic.AuthenticationError) throw new HttpsError('failed-precondition', 'La clave de Claude no es válida.');
      if (error instanceof Anthropic.PermissionDeniedError) throw new HttpsError('failed-precondition', 'La cuenta de Claude no tiene permiso (¿saldo o facturación?).');
      if (error instanceof Anthropic.RateLimitError) throw new HttpsError('resource-exhausted', 'Demasiadas peticiones seguidas. Prueba en un minuto.');
      if (error instanceof Anthropic.BadRequestError) throw new HttpsError('invalid-argument', `Petición no válida: ${error.message}`);
      if (error instanceof Anthropic.APIError) throw new HttpsError('unavailable', 'Claude no está disponible ahora mismo. Prueba en un rato.');
      throw new HttpsError('internal', 'No se ha podido responder.');
    }
    // Se devuelve el contenido tal cual (los bloques de pensamiento incluidos): la app lo reenvía sin tocar en el siguiente turno.
    return { content: response.content, stop_reason: response.stop_reason };
  },
);
