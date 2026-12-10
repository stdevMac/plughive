// Tests assert English text whatever the machine's language is.
import { availableLocales, ensureLocale, setLocale } from "../src/i18n";

await Promise.all(availableLocales().map((l) => ensureLocale(l.code)));
setLocale("en");
