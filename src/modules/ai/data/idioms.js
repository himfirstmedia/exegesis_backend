import { createRequire } from 'node:module';
import { readerPhrases } from './readerPhrases.js';

const require = createRequire(import.meta.url);
const variants = require('./paraphrases.json');
export const linkedForms = require('./linkedForms.json');
export const associations = require('./equivalents.json');
export const dictionary = { ...require('./hebrew.json'), ...require('./greek.json') };

// Phrases where a literal alignment can include an adjacent article or
// preposition, or where an English word represents several target words.
// Both sides must actually occur in the same verse. Never apply globally.
export const equivalents = new Map([
  ['formless', 'without form'], ['formless and void', 'without form and void'],
  ['surface', 'face'], ['expanse', 'firmament'],
  ['separate', 'divide'], ['separated', 'divided'], ['between', 'in the midst of'],
  ['vegetation', 'grass'], ['fruit trees', 'fruit tree'], ['crafty', 'cunning'],
  ['seed bearing', 'yields seed'], ['more crafty', 'more cunning'],
  ['kindred', 'family'], ['leave', 'get out of'], ["father's household", "father's house"],
  ['offspring', 'descendants'], ['household', 'house'], ['eternal', 'everlasting'],
  ['replied', 'answered'], ['gave birth', 'bore'], ['livestock', 'cattle'],
  ['robe', 'tunic'], ['jar', 'pitcher'], ['boy', 'lad'], ['burial site', 'burial place'],
  ['total', 'all the days'], ['steadfast love', 'lovingkindness'],
  ['sky', 'heaven'], ['therefore there is now', 'there is therefore now'],
  ['strike his heel', 'bruise His heel'], ['crush your head', 'bruise your head'],
  ['for those who are in christ jesus', 'to those who are in christ jesus'],
  ['god works all things together for the good', 'all things work together for good'],
  ['of those who love him', 'to those who love God'],
  ['gives me strength', 'strengthens me'], ['testify', 'bear witness'],
  ['are in agreement', 'agree as one'],
  ['only son', 'only begotten son'], ['one and only son', 'only begotten son'],
  ['israelites', 'children of israel'], ['loving devotion', 'mercy'],
  ['was the father of', 'begot'], ['gave birth to', 'bore'], ['named him', 'called his name'],
  ['living creatures', 'living creature'],
  ['citadels', 'palaces'], ['brothers', 'brethren'], ['foreigner', 'stranger'],
  ['foreigners', 'strangers'], ['banquet', 'feast'], ['shackles', 'fetters'],
  ['sacred', 'holy'], ['arrogant', 'proud'], ['scattered', 'dispersed'],
  ['scroll', 'book'], ['hill country', 'mountains'],
  ['the whole world', 'the whole earth'], ['take possession of', 'possess'],
  ['listen to', 'hear'], ['got up', 'arose'],
  ['do not be afraid', 'do not fear'], ['be afraid', 'fear'], ['the evil one', 'the wicked one'],
  ['drives out', 'casts out'], ['gazed upon', 'looked upon'],
  ['no suitable helper was found', 'there was not found a helper comparable to him'],
  ['suitable helper', 'helper comparable to him'], ['a righteous man', 'a just man'],
  ['ask her opinion', 'ask her personally'],
  ['all the families of the earth will be blessed through you', 'in you all the families of the earth shall be blessed'],
  ['so shall your offspring be', 'so shall your descendants be'],
  ['i will surely bless you', 'blessing i will bless you'],
  ['i will establish my covenant between me and you', 'i will make my covenant between me and you'],
  ['he will be a wild donkey of a man', 'he shall be a wild man'],
  ['have you eaten from the tree of which i commanded you not to eat', 'have you eaten from the tree of which i commanded you that you should not eat'],
]);

// Some editors quote a paraphrase rather than either version. Require the
// corresponding BSB wording as well as the exact NKJV target.
export const paraphrases = new Map(Object.entries(variants));
for (const [label, bsb, nkjv] of readerPhrases) {
  paraphrases.set(label, [[bsb, nkjv], ...(paraphrases.get(label) || [])]);
}

export { lexicalForms } from './lexicalForms.js';
