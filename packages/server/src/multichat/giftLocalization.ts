/**
 * Spanish (Mexico) names for the gifts TikTok sends in English.
 *
 * The protocol reports gift names in English ("Rose", "Finger Heart"). The
 * visible alerts and the TTS templates should read them in natural es-MX.
 * Names that are already Spanish (or unknown custom gifts) pass through
 * untouched, and `en` keeps the original name.
 */
import type { AlertLanguage } from "@tiklive/contracts";

const ES_MX_GIFTS: Readonly<Record<string, string>> = {
  // Required by the product spec.
  rose: "Rosa",
  "finger heart": "Corazón con dedos",
  doughnut: "Dona",
  donut: "Dona",
  perfume: "Perfume",
  swan: "Cisne",
  galaxy: "Galaxia",
  lion: "León",
  universe: "Universo",
  gg: "GG",
  "ice cream cone": "Cono de helado",
  "ice cream": "Helado",
  "heart me": "Quiéreme",
  weights: "Pesas",
  corgi: "Corgi",
  "hand heart": "Corazón con manos",
  sunglasses: "Lentes de sol",
  cap: "Gorra",
  crown: "Corona",

  // Other frequent gifts in the TikTok catalog.
  tiktok: "TikTok",
  star: "Estrella",
  heart: "Corazón",
  "money gun": "Pistola de dinero",
  "sports car": "Auto deportivo",
  "private jet": "Jet privado",
  yacht: "Yate",
  "gold mine": "Mina de oro",
  castle: "Castillo",
  rocket: "Cohete",
  fireworks: "Fuegos artificiales",
  bouquet: "Ramo",
  bear: "Oso",
  unicorn: "Unicornio",
  dragon: "Dragón",
  butterfly: "Mariposa",
  diamond: "Diamante",
  trophy: "Trofeo",
  guitar: "Guitarra",
  microphone: "Micrófono",
  headphones: "Audífonos",
  cake: "Pastel",
  coffee: "Café",
  pizza: "Pizza",
  "little crown": "Coronita",
  "hand hearts": "Corazones con manos",
  "finger hearts": "Corazones con dedos",
  "heart eyes": "Ojos de corazón",
  "love you": "Te quiero",
  "so proud": "Muy orgulloso",
  "good job": "Buen trabajo",
  "take it easy": "Tómalo con calma",
  "hello kitty": "Hello Kitty",
  "sweet dreams": "Dulces sueños",
  "lucky cat": "Gato de la suerte",
  "golden rose": "Rosa dorada",
  "red rose": "Rosa roja",
  "white rose": "Rosa blanca",
  "blue rose": "Rosa azul",
  "pink rose": "Rosa rosa",
  "sending love": "Enviando amor",
  "in love": "Enamorado",
  "kiss me": "Bésame",
  "first love": "Primer amor",
  "let it rain": "Que llueva",
  "make it rain": "Haz que llueva",
  "sunshine": "Rayito de sol",
  "moon": "Luna",
  "sun": "Sol",
  "ocean": "Océano",
  "fire": "Fuego",
  "flame": "Llama",
  "snowflake": "Copo de nieve",
  "rainbow": "Arcoíris",
  "clover": "Trébol",
  "four leaf clover": "Trébol de cuatro hojas",
  "gift box": "Caja de regalo",
  "treasure chest": "Cofre del tesoro",
  "crystal ball": "Bola de cristal",
  "magic wand": "Varita mágica",
  "wizard hat": "Sombrero de mago",
  "party popper": "Cañón de confeti",
  "confetti": "Confeti",
  "balloon": "Globo",
  "balloons": "Globos",
  "birthday cake": "Pastel de cumpleaños",
  "champagne": "Champaña",
  "wine": "Vino",
  "beer": "Cerveza",
  "soccer ball": "Balón de fútbol",
  "basketball": "Balón de básquetbol",
  "football": "Balón de fútbol americano",
  "game controller": "Control de videojuegos",
  "gaming": "Gaming",
  "rocket ship": "Nave espacial",
  "ufo": "Ovni",
  "alien": "Alienígena",
  "ghost": "Fantasma",
  "pumpkin": "Calabaza",
  "christmas tree": "Árbol de Navidad",
  "santa": "Santa",
  "snowman": "Muñeco de nieve",
  "valentine": "San Valentín",
  "cupid": "Cupido",
  "angel": "Ángel",
  "devil": "Diablito",
  "skull": "Calavera",
  "crossbones": "Huesos cruzados",
  "fairy": "Hada",
  "mermaid": "Sirena",
  "princess": "Princesa",
  "queen": "Reina",
  "king": "Rey",
  "knight": "Caballero",
  "sword": "Espada",
  "shield": "Escudo",
  "magic book": "Libro mágico",
  "graduation cap": "Birrete de graduación",
  "medal": "Medalla",
  "gold medal": "Medalla de oro",
  "first place": "Primer lugar",
  "handshake": "Apretón de manos",
  "thumbs up": "Pulgar arriba",
  "high five": "Choca esos cinco",
  "wave": "Saludo",
  "wink": "Guiño",
  "smile": "Sonrisa",
  "laugh": "Risa",
  "cry": "Llanto",
  "angry": "Enojo",
  "surprised": "Sorpresa",
  "thinking": "Pensando",
  "sleepy": "Somnoliento",
  "cool glasses": "Lentes geniales",
};

const LEADING_ARTICLE = /^(?:a|an|the)\s+/iu;
const WHITESPACE = /\s+/gu;

/** Lowercase, trim, collapse spaces and drop a leading English article. */
export function normalizeGiftName(name: string): string {
  return name.normalize("NFKC").trim().toLocaleLowerCase("en-US").replace(WHITESPACE, " ").replace(LEADING_ARTICLE, "").trim();
}

/**
 * Localizes a TikTok gift name. `en` and unknown/already-Spanish names are
 * returned with their original spelling and spacing.
 */
export function localizeGiftName(name: string, language: AlertLanguage): string {
  if (language === "en") return name;
  const original = name.trim();
  if (original.length === 0) return name;
  return ES_MX_GIFTS[normalizeGiftName(original)] ?? name;
}

/** Exposed for tests and tooling that needs to inspect the dictionary. */
export const GIFT_NAMES_ES_MX: Readonly<Record<string, string>> = ES_MX_GIFTS;
