# Strong’s headword fallback

`headwords.json` contains only lemmas and romanizations from the
[Open Scriptures Strong’s dictionaries](https://github.com/openscriptures/strongs/tree/0acd2f251c2d35ff8db2dece4e0593979d3ac223),
based on James Strong’s Hebrew (1894) and Greek (1890) dictionaries. Hebrew
e-text/editing credits: David Instone-Brewer and David Troidl. Greek XML
edition: Ulrik Petersen. The upstream JSON editions are copyright Open
Scriptures (Hebrew 2010, Greek 2009), CC BY-SA. This extracted dataset is
distributed under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/).

The extraction drops definitions and pronunciations, sorts by Strong’s number,
and applies Unicode NFC. Rebuild from the pinned source with
`node scripts/build-strongs-headwords.mjs` from `backend/`. The service reads
the bundled data locally; it does not call the upstream source at runtime.
