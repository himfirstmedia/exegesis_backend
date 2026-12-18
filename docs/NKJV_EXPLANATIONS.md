# NKJV explanation model

## Book coverage

The generator accepts passages from all 66 canonical books. Genesis supplied
the editorial examples used to tune the summarizer; it is not a runtime
restriction. Generation requires an existing BSB/Berean explanation and the
matching Scripture in both editions. A stored NKJV explanation can be read
directly with the matching NKJV Scripture. A book can be fully available in the
NKJV Bible reader while some or all of its verse explanations are still missing.

Run `npm run report:verse-explanations -- --missing` to locate gaps in the
stored studies. Use the [verse explanation importer](VERSE_EXPLANATION_IMPORT.md)
to add reviewed source studies. Those passages are then eligible for NKJV
generation without changing or retraining the engine.

## Evidence and editorial exclusions

The [Genesis reference document](https://docs.google.com/document/d/10JkPC5llZ-IMyasnwHaArq5X02rYarC7NgnM5c6jkLo/edit?tab=t.0)
had 380 entries in chapters 1–15. **Never train on its Genesis 5:20 entry**:
it discusses Methuselah instead of Jared. The trainer removes it before parsing,
including if the opening quotation is later corrected. Two headings say KJV
(4:16 and 15:6); both copies of 8:13 are ambiguous. Of 375 remaining unique
entries, 147 matched both the configured NKJV verse (ignoring case, whitespace
and punctuation) and a hydrated BSB/Berean record by chapter and verse. Rejection
does not by itself prove a factual error. Only the 147 verified pairs contribute
to the profile. One lacks a separate application.

The database snapshot had 1,533 Genesis explanations (1,415 BSB, 118 Berean).
The two names describe the same source edition. Use the shared-study reader:
some records have a link whose current text supersedes their legacy columns.

## Style and order

Word counts are whitespace-delimited. The range is the 10th–90th percentile
in the verified pairs, not a clipping rule. Sentence counts are medians.

| Section | BSB median | NKJV median (range) | Sentences | Function |
|---|---:|---:|---:|---|
| Explain | 229 | 64 (49–93) | 4 | Identify the action or claim, unpack a phrase, explain its significance. |
| Application | 54 | 47 (36–64) | 3 | Shift to believers or the reader; connect a circumstance to a response. |
| Learn more / introduction | 59 | 47 (38–69) | 3 | Connect the verse to its wider theme and everyday implications. |
| Author | 37 | 18 (10–39) | 1 | Brief attribution; retain qualifications such as “traditionally.” |
| Book | 40 | 22 (13–50) | 1 | Locate the book in the biblical narrative. |
| Context | 61 | 42 (33–61) | 2 | Locate the event in the chapter and explain the transition. |
| Final thoughts | 103 | 43 (33–55) | 3 | Recap the main claim and close with a response. |

The passage comes first. Narrative prose often names the reference or starts
with “This verse”; past events are interpreted in the present tense. The voice
shifts from explanation to second person or “believers,” then short imperative
actions and declarative takeaways. The document alternates standalone headings,
inline labels and application sentences embedded in the explanation.

Lists (median item count × words per item, BSB → NKJV): word studies 5×23 →
5×14; practical actions 5×31 → 5×10; themes 5×3 → 4×5; cross-references
5×25 → 5×9; takeaways 3×34 → 3×9. Document counts include headwords and
reference labels; database counts use definition or commentary alone. The
generator keeps actual IDs, ordering and counts rather than padding or dropping
links. It extracts short headings or first sentences for these lists.

## Training and evaluation

From `backend/`, configure `DATABASE_URL` and supply the NKJV XML (see below), export
the Google document as plain UTF-8 text outside the repo, then run:

```sh
node scripts/train-nkjv.mjs /path/to/genesis.txt
NODE_ENV=test node scripts/train-edition-terms.mjs
```

The first script reads the DB and XML, reports distributions, and regenerates
`src/modules/ai/profile.js` with numeric coefficients and word budgets only.
It does not persist Scripture or write studies. Review the profile diff before
deploying. No document download, training job or external model is needed at
request time.

The second script uses the local BSB and NKJV XML (test mode bypasses Redis).
It compares matching references across all 66 books, excluding Genesis 5:20.
Only count a changed word once per verse and require the same neighboring
words on both sides. Keep mutual best matches supported by at least four
verses and Dice overlap of at least 0.5. `terms.js` stores token associations,
not passages. These are evidence for a particular alignment, not synonyms
to substitute throughout the commentary. The initial run compared 31,085
verse pairs and retained 354 single-word associations.

For each prose field, a ridge regression predicts sentence relevance from
position, overlap with the passage and source topic, length, dependent openings,
personal address and references. Its training target is set-based term F1 with
the corresponding document section. Inference scores contiguous windows of
complete sentences, penalizing deviation from the target length. It avoids
starting mid-thought with dependent pronouns. An oversized single sentence
can exceed the budget. This is extractive summarization: the model selects
existing prose; it cannot independently check theology or write missing studies.

Training on chapters 1–12 and testing on 27 matched entries in 13–15 gave
58/64/68 words (p10/median/p90) for explanations and mean term F1 of 0.248.
F1 measures shared vocabulary, not accuracy or editorial equivalence. The final
profile refits all verified pairs. Results outside Genesis have not been
validated against a parallel editorial corpus. The v1 Genesis-wide read check produced
1,533 studies (55/63/69 explanation words at p10/median/p90). Each main
quotation matched NKJV XML and all 10,478 study IDs/positions were preserved.
260 headings were adapted and 1,314 retained an explicit BSB attribution.
25 of 7,627 cross-reference ranges could not be resolved. Keep
the citation and commentary but omit the quotation rather than guessing a range.

## NKJV-first generation (`extractive-v2`)

`passage.js` compares ordered tokens in matching verses, distinguishing insertions,
omissions, changes and moves. The NKJV clause boundaries and changed terms
contribute to sentence selection. Prose comes from the hydrated BSB study.
For significant expansions the engine looks for supporting sentences in that
study and uses a limited set of text-triggered explanations for contrasts and
witness statements. It does not infer doctrine from a word count. Unexplained
expansions are surfaced in the admin preview for editorial review.

Word studies retain their order and IDs. `alignment` distinguishes literal
matches (`exact`), Strong’s-backed forms (`lemma`), supported phrase matches
(`aligned`), BSB-only headings (`source`), and `related` concepts. Matching
an English heading does not prove its original-language attribution. Dictionary
citations and study references are read from NKJV XML, including when the
reader localizes commentary into another language.

`validation.js` checks the main passage, source links, section completeness,
quotation boundaries, duplication and unresolved expansions. A missing main
passage, lost link or unsupported mapped heading prevents publication. Other
findings are recorded by field in `generation.quality.issues`; `requiresReview`
is an editorial flag, not a theological accuracy score. The checks run on the
English study before localization.

## Expanded vocabulary and quality audit

See the [data inventory, attribution and rebuild instructions](../src/modules/ai/data/README.md).
The generator uses paired wording, linked study glosses, dictionary evidence,
and reference-specific notes. Missing takeaways can use practical application
details; missing final thoughts can use unused authored explanation sentences.
An unavailable range can resolve to its starting verse only when the full
stored quotation matches that BSB verse after normalization. `canonicalVerseEnd`
retains the original end. Verified missing links carry `linkSource: "morphhb"`;
concepts and grammatical forms use `studyKind` instead of an invented ID.

In a local comparison of 1,972 hydrated records, all generated successfully.
The same sample went from 304 unresolved additions, 9 grammar flags, 165
quotation flags, 97 missing fields, 29 unavailable passages and 9 missing
lemma flags to zero in those six categories. This includes detector corrections
and notes written for the sample; it is not a held-out accuracy estimate.
Of 13,014 headings, 8,548 were exact, 993 lemma-backed and 286 aligned.
The remaining 1,296 BSB-only and 1,891 related headings still require review,
as do nine duplicate-text findings. Genesis 5:20 was checked separately using
the live XML and hydrated study: it identifies Jared and his 962 years.

## Request path

```http
POST /bible/get-verse-explanation
Content-Type: application/json

{"bookName":"Genesis","chapter":5,"verseNumber":20,"bibleVersion":"NKJV","lang":"en"}
```

`/reader/stream` uses `kind: "verse-explanation"` and `params.bibleVersion`.
`POST /ai/explain` accepts `{book,chapter,verse,bibleVersion?,lang?}` (default
NKJV) and returns the same rich envelope. This replaces the old depth/batch
templates and retires `/ai/generate-prompt`. No active in-repo screen used
those templates. External integrations using the former schema must migrate.

The Bible endpoint defaults to the canonical record. Explicit NKJV requests
use the configured XML, never the historical Tyndale alias. Missing XML returns
503; missing source or incomplete main passage returns 404. A stored NKJV
record takes precedence. The generated English response has `verseText`,
`generation.method`, `generation.sourceVersion`, rich sections and legacy
aliases. `wording.js` compares the passage in both editions **before** ranking
sentences. It aligns recognizable quotes using surrounding words and checks
edition-specific idioms against the actual verse. A single-word gap requires
lexical evidence from the linked definition or the learned associations.
For example, Genesis 1:6 uses “firmament” rather than “expanse”; the Hebrew
study and Strong’s ID remain linked. If the selected paragraph omits the
changed term, the service can add a short definition from that linked study
within the section budget. Ambiguous recognized source phrases are labeled
BSB; ordinary paraphrases may retain source vocabulary. Localization follows
generation. The canonical cache is shared; stream cache keys hash the result.

Place the approved `EnglishNKJBible.xml` in
`backend/src/modules/bible-translations/Holy-Bible-XML-Format/` for local use.
On Railway, mount a private volume at `/data/bibles` with that file at its
root. The backend loads either location at startup without an environment
variable. `BIBLE_NKJV_XML_PATH` remains an optional override for other layouts.
Downloads are separate from online generation. Use **Admin → Bible Downloads**
to enable NKJV after confirming the agreement permits public downloads of the
entire edition. If no admin setting exists, `BIBLE_NKJV_ALLOW_DOWNLOAD` supplies
the initial default (disabled unless explicitly set to `true`).

The admin list keeps its existing cursor pagination and source IDs. Search
`NKJV` to find eligible cards. Open one and select **Preview NKJV**. Editing
always loads the original. The generated view has no row or write path of its
own; source edits take effect through normal source cache invalidation.
