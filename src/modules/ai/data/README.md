# NKJV wording evidence

`idioms.js` combines curated exceptions with local lookup tables. The displayed
Scripture always comes from the configured edition. These tables contain
candidate associations, not interchangeable synonyms.

| File | Contents |
|---|---|
| `equivalents.json` | 1,922 recurring phrase pairs under 1,447 source keys, supported by at least three references |
| `paraphrases.json` | 387 alternate-edition triples under 341 labels |
| `readerPhrases.js` | 70 editorial variants with separate BSB and NKJV anchors |
| `linkedForms.json` | 4,100 source/target pairs for 2,424 Strong’s IDs, including unchanged forms |
| `lexicalForms.js` | Curated modern renderings for 134 IDs |
| `hebrew.json`, `greek.json` | Historical dictionary renderings filtered to vocabulary found in NKJV (7,001 Hebrew and 4,016 Greek entries) |
| `expressions.js` | 69 expression patterns and short explanatory notes |
| `genesisNotes.js`, `passageNotes.js` | Reference-specific notes keyed to wording in a single verse |
| `referenceNotes.js` | 54 anchored explanations for citations without authored commentary |
| `links.js` | 50 lexical supplements and 10 concept or grammatical classifications for unlinked studies |
| `grammar.js` | Filters for grammatical words, negation, incomplete phrases and prose substitutions |

## Rebuild

From `backend/`, supply the NKJV XML in the translation directory or via
`BIBLE_NKJV_XML_PATH`, and configure the shared-study `DATABASE_URL`. Review
generated diffs after rebuilding:

```sh
NODE_ENV=test node scripts/build-edition-vocabulary.mjs
NODE_ENV=test node scripts/build-edition-variants.mjs
npx jest --runInBand src/modules/ai
```

The vocabulary builder can instead take a directory containing the pinned
`hebrew.js` and `greek.js`. The variants builder compares BSB and NKJV against
KJV, ASV, YLT and Darby. It uses matching context around short gaps and counts
distinct references, not the number of editions. Learned triples and linked
forms require at least two references. Only single-link hydrated word studies
contribute to the linked table. Both scripts exclude Genesis 5:20.

For manual additions, verify the anchors against both editions. A paraphrase
row is `[reader label, BSB phrase, NKJV phrase]`. Only unambiguous matches
are accepted; learned alternatives also require ordinary phrase alignment.
Keep lexical supplements specific to the reference and heading. Check Hebrew
versification before mapping a verse (especially Numbers 17).

## Attribution

`hebrew.json` and `greek.json` are filtered, normalized extracts of `kjv_def`
from the [Open Scriptures Strong’s dictionaries](https://github.com/openscriptures/strongs/tree/0acd2f251c2d35ff8db2dece4e0593979d3ac223),
based on James Strong’s Hebrew (1894) and Greek (1890) dictionaries. Hebrew
e-text/editing: David Instone-Brewer and David Troidl. Greek XML: Ulrik Petersen.
Upstream JSON © Open Scriptures (Hebrew 2010, Greek 2009), CC BY-SA.
These two adapted datasets are distributed under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).
The verse-specific annotations were checked against the
[Open Scriptures Hebrew Bible WLC lemmas](https://github.com/openscriptures/morphhb/tree/master/wlc).
