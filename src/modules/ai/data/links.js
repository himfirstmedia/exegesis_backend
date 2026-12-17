// Checked against Open Scriptures morphhb WLC verse lemmas. These are
// read-time annotations only. A grammatical suffix is not a standalone root.
const annotations = {
  '1 Samuel 1:1': { 'Zuphite / Ephrathite': ['H673'] },
  'Jonah 1:6': { Captain: ['H7227', 'H2259'] },
  'Genesis 21:34': { Sojourner: ['H1481'] },
  'Genesis 25:19': { 'Generational Continuity': ['H8435', 'H1121', 'H3205'] },
  'Genesis 26:27': { 'From You': ['H854'] },
  'Genesis 7:7': { Escape: 'concept' },
  'Genesis 21:28': { 'Covenant Witness': 'concept' },
  'Genesis 31:9': { 'To Me': 'grammatical-form' },
  'Genesis 34:15': { Us: 'grammatical-form' },
  '1 Samuel 4:2': { 'Four Thousand': ['H702', 'H505'] },
  '1 Samuel 5:5': { 'Therefore / Therefore Neither': ['H5921', 'H3651', 'H3808'] },
  '1 Samuel 8:7': { Me: 'grammatical-form' },
  '1 Samuel 10:5': { 'Musical Instruments': ['H5035', 'H8596', 'H2485', 'H3658'] },
  '1 Samuel 10:24': { 'Like Him': ['H3644'] },
  '1 Samuel 11:1': { 'Jabesh-gilead': ['H3003', 'H1568'] },
  '1 Samuel 11:4': { 'Lifted Up Their Voices': ['H5375', 'H6963'] },
  '1 Samuel 11:7': { 'Terror of the LORD': ['H6343', 'H3068'] },
  '1 Samuel 25:38': { About: 'grammatical-form' },
  '1 Samuel 26:15': { Equal: ['H3644'] },
  '1 Samuel 26:18': { Why: ['H4100'] },
  'Jonah 1:7': { 'Who / On Whose Account': ['H4310'] },
  'Micah 6:9': { 'Fear / Regard the Name': ['H3372', 'H8034'] },
  'Micah 6:10': { 'Short / Scant Measure': ['H374', 'H7332'], 'Accursed / Denounced': ['H2194'] },
  'Micah 6:14': { 'Hunger / Emptiness': ['H3445'] },
  'Micah 7:1': { 'Vineyard / Gleaning of Grapes': ['H5955', 'H1210'] },
  'Numbers 16:4': { 'Fell Facedown': ['H5307', 'H5921', 'H6440'] },
  'Numbers 16:6': { Censers: ['H4289'] },
  'Numbers 16:23': { 'Then / And': 'grammatical-form' },
  // English Numbers 17:1,6,12 correspond to WLC 17:16,21,27.
  'Numbers 17:1': { 'To Moses': ['H413', 'H4872'], 'The LORD Said': ['H3068', 'H1696'] },
  'Numbers 17:6': { 'Aaron’s Staff': ['H4294', 'H175'] },
  'Numbers 17:12': { 'We Are Perishing': ['H6'] },
  'Numbers 18:10': { 'May Eat': ['H398'] },
  'Numbers 18:11': { Yours: 'grammatical-form' },
  'Numbers 18:14': { 'Belongs to You': 'grammatical-form', Devoted: ['H2764'], Devotion: ['H2764'] },
  'Leviticus 21:20': {
    Blemish: 'concept', Hunchback: ['H1384'], 'Eye Defect': ['H8400'], 'Festering Wound': ['H1618'],
  },
  'Leviticus 21:21': {
    'Descendant / Seed': ['H2233'], Priest: ['H3548'], 'Blemish / Physical Defect': ['H3971'],
    'Approach / Draw Near': ['H7126'], 'Food / Bread': ['H3899'],
  },
  'Leviticus 21:22': { Eat: ['H398'], 'Most Holy': ['H6944'], Holy: ['H6944'], God: ['H430'] },
  'Leviticus 21:23': {
    'Physical Defect / Blemish': ['H3971'], Veil: ['H6532'], Altar: ['H4196'], Sanctify: ['H6942'], LORD: ['H3068'],
  },
  'Leviticus 21:24': { Spoke: ['H1696'], Aaron: ['H175'], Sons: ['H1121'], Israelites: ['H1121', 'H3478'] },
};

export function annotateLink(record, row) {
  if (row.strongsId || row.strongsIds?.length || !row.surfaceText || Number(record.verseEnd) > Number(record.verseNumber)) return row;
  const entries = annotations[`${record.bookName} ${record.chapter}:${record.verseNumber}`];
  const gloss = row.surfaceText.split(/[–—]|\s-\s|\p{Script=Hebrew}/u)[0].trim();
  if (!entries || !Object.hasOwn(entries, gloss)) return row;
  const link = entries[gloss];
  if (typeof link === 'string') return { ...row, studyKind: link };
  return { ...row, strongsIds: [...link], strongsId: link.join('/'), linkSource: 'morphhb' };
}
