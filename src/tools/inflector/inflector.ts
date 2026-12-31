// Upstream: tools/inflector/inflector.go
//
// The Go RE2 patterns are translated by hand to JS RegExp. Both use ASCII
// \w ([0-9A-Za-z_]) and \W, so the classes below mean the same in both.
// Characters are Unicode code points, as Go's runes. Sanitize takes a JS
// RegExp pattern.

// columnifyRemoveRegex: Go `[^\w\.\*\-\_\@\#]+`. Every non-ASCII
// character is outside the class; without the u flag JS removes both halves
// of a surrogate pair, which removes the same character.
const columnifyRemoveRegex = /[^\w.*\-_@#]+/g;

// snakecaseSplitRegex: Go `[\W_]+`
const snakecaseSplitRegex = /[\W_]+/;

// unicode.IsSpace
const goSpace = String.raw`\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;
const trimSpaceRegex = new RegExp(`^[${goSpace}]+|[${goSpace}]+$`, "g");

const letterRegex = /^\p{L}$/u;
const numberRegex = /^\p{N}$/u;

// strings.TrimSpace (unicode.IsSpace, which unlike JS trim() includes
// U+0085 and excludes U+FEFF)
function trimSpace(s: string): string {
  return s.replaceAll(trimSpaceRegex, "");
}

// Greek letters with iota subscript, whose simple uppercase mapping (the
// one Go's unicode.ToUpper uses) is a titlecase letter, while JS's full
// mapping expands them to two characters
function greekIotaUpper(cp: number): number | undefined {
  if (
    (cp >= 0x1f_80 && cp <= 0x1f_87) ||
    (cp >= 0x1f_90 && cp <= 0x1f_97) ||
    (cp >= 0x1f_a0 && cp <= 0x1f_a7)
  ) {
    return cp + 8;
  }
  switch (cp) {
    case 0x1f_b3:
      return 0x1f_bc;
    case 0x1f_c3:
      return 0x1f_cc;
    case 0x1f_f3:
      return 0x1f_fc;
  }
  return undefined;
}

// unicode.ToUpper: the simple (one to one) uppercase mapping. JS only has
// the full mapping; where it expands to several characters (ß, ŉ, ﬀ ...)
// Go's simple mapping keeps the character, except for the Greek letters
// above.
export function toUpperRune(ch: string): string {
  const upper = ch.toUpperCase();
  if (Array.from(upper).length === 1) {
    return upper;
  }
  const greek = greekIotaUpper(ch.codePointAt(0) as number);
  return greek === undefined ? ch : String.fromCodePoint(greek);
}

// UcFirst converts the first character of a string into uppercase.
export function ucFirst(str: string): string {
  if (str === "") {
    return "";
  }
  const first = String.fromCodePoint(str.codePointAt(0) as number);
  return toUpperRune(first) + str.slice(first.length);
}

// Columnify strips invalid db identifier characters.
export function columnify(str: string): string {
  return str.replaceAll(columnifyRemoveRegex, "");
}

// Sentenize converts and normalizes a string into a sentence.
export function sentenize(str: string): string {
  str = trimSpace(str);
  if (str === "") {
    return "";
  }
  str = ucFirst(str);
  // Go compares the last byte; '.', '?' and '!' are ASCII, so the last
  // UTF-16 unit gives the same answer
  const lastChar = str.at(-1);
  if (lastChar !== "." && lastChar !== "?" && lastChar !== "!") {
    return str + ".";
  }
  return str;
}

// Sanitize removes all characters matching the JS RegExp removePattern.
// Throws if the pattern is not a valid regular expression.
export function sanitize(str: string, removePattern: string): string {
  return str.replaceAll(new RegExp(removePattern, "g"), "");
}

// Snakecase removes all non word characters and converts any english text
// into snake case. "ABBREVIATIONS" are preserved, eg. "myTestDB" becomes
// "my_test_db".
export function snakecase(str: string): string {
  let result = "";
  // split at any non word character and underscore; the words are ASCII
  // letters and digits only
  for (const word of str.split(snakecaseSplitRegex)) {
    if (word === "") {
      continue;
    }
    if (result.length > 0) {
      result += "_";
    }
    for (let i = 0; i < word.length; i++) {
      const c = word[i] as string;
      // an uppercase letter that does not follow another uppercase letter
      if (isASCIIUpper(c) && i > 0 && !isASCIIUpper(word[i - 1] as string)) {
        result += "_";
      }
      result += c;
    }
  }
  return result.toLowerCase();
}

function isASCIIUpper(c: string): boolean {
  return c >= "A" && c <= "Z";
}

// Camelize converts the provided string to its "CamelCased" version (non
// alphanumeric characters are removed), eg. "send_email" becomes
// "SendEmail".
export function camelize(str: string): string {
  let result = "";
  let isPrevSpecial = false;
  for (const c of str) {
    if (!letterRegex.test(c) && !numberRegex.test(c)) {
      isPrevSpecial = true;
      continue;
    }
    if (isPrevSpecial || result.length === 0) {
      isPrevSpecial = false;
      result += toUpperRune(c);
    } else {
      result += c;
    }
  }
  return result;
}

// Old-new replacement characters mapping used by the Slugify helper.
//
// Please note that it is manually complied from various internet
// resources and it is incomplete. More characters can be added on
// users demand as long as there is no ambiguity in the "translation".
const slugifyReplacer = new Map<string, string>([
  // german
  ["ä", "ae"],
  ["ö", "oe"],
  ["ü", "ue"],
  ["ß", "ss"],

  // cyrillic
  ["а", "a"],
  ["б", "b"],
  ["в", "v"],
  ["г", "g"],
  ["д", "d"],
  ["е", "e"],
  ["ж", "zh"],
  ["з", "z"],
  ["и", "i"],
  ["й", "i"],
  ["к", "k"],
  ["л", "l"],
  ["м", "m"],
  ["н", "n"],
  ["о", "o"],
  ["п", "p"],
  ["р", "r"],
  ["с", "s"],
  ["т", "t"],
  ["у", "u"],
  ["ф", "f"],
  ["х", "h"],
  ["ц", "c"],
  ["ч", "ch"],
  ["ш", "sh"],
  ["щ", "sht"],
  ["ъ", "y"],
  ["ь", "x"],
  ["ю", "u"],
  ["я", "q"],
  ["ђ", "dj"],
  ["ё", "yo"],
  ["є", "ye"],
  ["і", "i"],
  ["ґ", "g"],
  ["ї", "i"],
  ["ј", "j"],
  ["ћ", "c"],
  ["ы", "y"],
  ["э", "e"],

  // spanish/french
  ["á", "a"],
  ["à", "a"],
  ["â", "a"],
  ["é", "e"],
  ["è", "e"],
  ["ë", "e"],
  ["ê", "e"],
  ["æ", "ae"],
  ["ç", "c"],
  ["î", "i"],
  ["í", "i"],
  ["ï", "i"],
  ["ô", "o"],
  ["ó", "o"],
  ["œ", "oe"],
  ["ù", "u"],
  ["ú", "u"],
  ["û", "u"],
  ["ÿ", "y"],
  ["ñ", "n"],

  // greek
  ["α", "a"],
  ["ά", "a"],
  ["β", "v"],
  ["γ", "g"],
  ["δ", "d"],
  ["ε", "e"],
  ["έ", "e"],
  ["ζ", "z"],
  ["η", "i"],
  ["θ", "th"],
  ["ι", "i"],
  ["ί", "i"],
  ["κ", "k"],
  ["λ", "l"],
  ["μ", "m"],
  ["ν", "n"],
  ["ξ", "x"],
  ["ο", "o"],
  ["ό", "o"],
  ["π", "p"],
  ["ρ", "r"],
  ["σ", "s"],
  ["ς", "s"],
  ["τ", "t"],
  ["υ", "u"],
  ["ύ", "u"],
  ["φ", "f"],
  ["χ", "ch"],
  ["ψ", "ps"],
  ["ω", "o"],
]);

// Slugify returns a "slugified" version of the provided plain string, meaning:
//   - the output is lower-cased without punctuation
//   - known mapped characters are transliterated to their english equivalent
//   - spaces and other special characters are replaced with a single delimiter
//
// Returns an empty string if all characters are unknown.
//
// For example:
//
//	inflector.Slugify("Здравей, свят 123!", "-") // "zdravei-svqt-123"
//	inflector.Slugify("!@#", "-") // "" (empty string because the characters are unknown)
export function slugify(str: string, delimiter: string): string {
  let result = "";

  let isPrevSpecial = false;
  let hasAtleastOneChar = false;

  // Go's strings.ToLower maps each rune with the simple lowercase mapping:
  // U+0130 is "i", not "i" + U+0307 as JS's full lowercase produces
  let lowered = "";
  for (const c of str) {
    lowered += c === "\u0130" ? "i" : c.toLowerCase();
  }
  str = Array.from(lowered, (c) => slugifyReplacer.get(c) ?? c).join("");

  for (const c of str) {
    if ((c >= "a" && c <= "z") || (c >= "0" && c <= "9")) {
      if (isPrevSpecial) {
        isPrevSpecial = false;
        result += delimiter;
      }

      hasAtleastOneChar = true;
      result += c;
    } else if (!isPrevSpecial && hasAtleastOneChar) {
      isPrevSpecial = true;
    }
  }

  return result;
}
