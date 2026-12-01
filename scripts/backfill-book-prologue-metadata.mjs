// Backfill the book-overview metadata that the editorial import never carried.
//
//   node scripts/backfill-book-prologue-metadata.mjs [--dry-run]
//
// The overview import (scripts/import-book-overviews.mjs) only writes the fields
// present in the Google Doc. Books that were created by that import therefore
// have no author, key theme, themes, people, key verses, Christ connection or
// writing date, which left their admin cards and detail pages incomplete.
// This script fills those fields for the affected books, records the default
// admin as creator when no editor exists, and gives the whole-book intro
// sections a visible chapter range.
import { prisma } from '../src/config/db.js';
import { defaultOverviewTitle } from '../src/modules/book-prologues/titles.js';

const DEFAULT_ADMIN_EMAIL = 'admin@gmail.com';
const dryRun = process.argv.includes('--dry-run');

const metadata = [
  {
    bookName: 'Deuteronomy',
    author: 'Moses',
    keyTheme: 'Love for God, covenant renewal, and faithful obedience',
    dateWritten: 'Traditionally the close of the wilderness period',
    locationWritten: 'The plains of Moab',
    mainThemes: ['Covenant faithfulness', 'Wholehearted love for God', 'Obedience and blessing', 'Remembering God’s works', 'Justice and community life'],
    keyPeople: ['Moses', 'Joshua', 'Aaron'],
    keyVerses: [
      'Deuteronomy 6:4–5 (BSB) — Love the LORD your God with all your heart, soul, and strength.',
      'Deuteronomy 18:15 (BSB) — A Prophet like Moses is promised.',
      'Deuteronomy 30:19–20 (BSB) — Choose life by loving and obeying God.',
      'Deuteronomy 31:8 (BSB) — The LORD Himself goes before you.',
    ],
    christConnection: 'The promised Prophet like Moses points to Jesus, and the covenant renewal of Deuteronomy anticipates the new covenant He establishes.',
  },
  {
    bookName: '1 Corinthians',
    author: 'Paul',
    keyTheme: 'The gospel applied to a divided church: unity, holiness, love, and resurrection',
    dateWritten: 'Approximately AD 53–55',
    locationWritten: 'Ephesus',
    mainThemes: ['Christian unity', 'Spiritual maturity', 'Moral integrity', 'Christian liberty', 'Spiritual gifts and love', 'The resurrection'],
    keyPeople: ['Paul', 'Sosthenes', 'Apollos', 'Cephas', 'Stephanas'],
    keyVerses: [
      '1 Corinthians 1:10 (BSB) — Be united in mind and conviction.',
      '1 Corinthians 6:19–20 (BSB) — Your body is a temple of the Holy Spirit.',
      '1 Corinthians 13:13 (BSB) — Faith, hope, and love remain.',
      '1 Corinthians 15:3–4 (BSB) — Christ died for our sins and was raised.',
    ],
    christConnection: 'Christ crucified is the power and wisdom of God, and His resurrection is the foundation of the believer’s hope.',
  },
  {
    bookName: '2 Corinthians',
    author: 'Paul',
    keyTheme: 'Comfort in suffering, reconciliation, and generous giving',
    dateWritten: 'Approximately AD 55–56',
    locationWritten: 'Macedonia',
    mainThemes: ['God’s comfort in affliction', 'The ministry of reconciliation', 'Generous giving', 'Boasting in weakness', 'Authentic ministry'],
    keyPeople: ['Paul', 'Titus', 'Timothy'],
    keyVerses: [
      '2 Corinthians 1:3–4 (BSB) — The God of all comfort comforts us in every affliction.',
      '2 Corinthians 5:17 (BSB) — In Christ we are a new creation.',
      '2 Corinthians 5:20–21 (BSB) — Be reconciled to God.',
      '2 Corinthians 12:9 (BSB) — My grace is sufficient for you.',
    ],
    christConnection: 'God reconciles sinners to Himself through Christ, who became sin for us so that we might become the righteousness of God.',
  },
  {
    bookName: 'Galatians',
    author: 'Paul',
    keyTheme: 'Justification by faith alone and freedom in Christ',
    dateWritten: 'Approximately AD 48–55',
    locationWritten: 'Uncertain — possibly Antioch or Galatia',
    mainThemes: ['Justification by faith', 'Freedom in Christ', 'The law and the promise', 'Life in the Spirit', 'The fruit of the Spirit'],
    keyPeople: ['Paul', 'Peter', 'Abraham', 'Barnabas'],
    keyVerses: [
      'Galatians 2:20 (BSB) — I have been crucified with Christ and I no longer live.',
      'Galatians 3:28 (BSB) — All are one in Christ Jesus.',
      'Galatians 5:1 (BSB) — Christ has set us free.',
      'Galatians 5:22–23 (BSB) — The fruit of the Spirit.',
    ],
    christConnection: 'Christ redeemed believers from the curse of the law by becoming a curse for them, so the promise of the Spirit is received by faith.',
  },
  {
    bookName: 'Ephesians',
    author: 'Paul',
    keyTheme: 'One new humanity in Christ, saved by grace',
    dateWritten: 'Approximately AD 60–62',
    locationWritten: 'Rome (house arrest)',
    mainThemes: ['Grace and salvation', 'Union with Christ', 'Unity of Jew and Gentile', 'The church as Christ’s body', 'Spiritual warfare', 'Household life'],
    keyPeople: ['Paul', 'Tychicus'],
    keyVerses: [
      'Ephesians 1:3 (BSB) — Every spiritual blessing in Christ.',
      'Ephesians 2:8–9 (BSB) — Saved by grace through faith.',
      'Ephesians 2:14 (BSB) — Christ Himself is our peace.',
      'Ephesians 6:10–11 (BSB) — Put on the full armor of God.',
    ],
    christConnection: 'Christ is head of the church and the source of every spiritual blessing; through His death He broke down the dividing wall and created one new people.',
  },
  {
    bookName: 'Philippians',
    author: 'Paul',
    keyTheme: 'Joy and humility in Christ through suffering',
    dateWritten: 'Approximately AD 60–62',
    locationWritten: 'Rome (house arrest)',
    mainThemes: ['Joy in adversity', 'The humility of Christ', 'Knowing Christ', 'Unity', 'Contentment'],
    keyPeople: ['Paul', 'Timothy', 'Epaphroditus', 'Euodia', 'Syntyche'],
    keyVerses: [
      'Philippians 1:6 (BSB) — He who began a good work will carry it to completion.',
      'Philippians 2:5–8 (BSB) — The humility of Christ.',
      'Philippians 3:10 (BSB) — Knowing Christ and the power of His resurrection.',
      'Philippians 4:6–7 (BSB) — Do not be anxious about anything.',
    ],
    christConnection: 'Christ humbled Himself to death on a cross and was exalted as Lord; believers are called to share His mind and know the power of His resurrection.',
  },
  {
    bookName: 'Colossians',
    author: 'Paul',
    keyTheme: 'The supremacy and sufficiency of Christ',
    dateWritten: 'Approximately AD 60–62',
    locationWritten: 'Rome (house arrest)',
    mainThemes: ['The supremacy of Christ', 'Fullness in Christ', 'Freedom from false teaching', 'New life in Christ', 'Household relationships'],
    keyPeople: ['Paul', 'Timothy', 'Epaphras', 'Onesimus'],
    keyVerses: [
      'Colossians 1:15–17 (BSB) — Christ is the image of the invisible God.',
      'Colossians 1:19–20 (BSB) — All fullness dwells in Him.',
      'Colossians 2:9–10 (BSB) — You have been filled in Christ.',
      'Colossians 3:1–3 (BSB) — Set your hearts on things above.',
    ],
    christConnection: 'Christ is the image of the invisible God, Creator and head of the church, in whom all the fullness of God dwells and through whom all things are reconciled.',
  },
  {
    bookName: '1 Thessalonians',
    author: 'Paul',
    keyTheme: 'Faith, love, and hope in the return of Christ',
    dateWritten: 'Approximately AD 50–51',
    locationWritten: 'Corinth',
    mainThemes: ['Faith, love, and hope', 'Christian example', 'Sexual purity', 'Work and daily life', 'The return of Christ'],
    keyPeople: ['Paul', 'Silas', 'Timothy'],
    keyVerses: [
      '1 Thessalonians 1:9–10 (BSB) — You turned to God from idols.',
      '1 Thessalonians 4:13–14 (BSB) — We grieve with hope.',
      '1 Thessalonians 4:16–17 (BSB) — The Lord will descend with a loud command.',
      '1 Thessalonians 5:16–18 (BSB) — Rejoice always, pray continually, give thanks.',
    ],
    christConnection: 'Jesus died and rose again and will return to raise the dead and gather His people, giving believers a living hope in grief.',
  },
  {
    bookName: '2 Thessalonians',
    author: 'Paul',
    keyTheme: 'Perseverance under persecution and the coming of Christ',
    dateWritten: 'Approximately AD 51–52',
    locationWritten: 'Corinth',
    mainThemes: ['Perseverance in persecution', 'God’s righteous judgment', 'The day of the Lord', 'Steadfast faith', 'Orderly living'],
    keyPeople: ['Paul', 'Silas', 'Timothy'],
    keyVerses: [
      '2 Thessalonians 1:4 (BSB) — Your perseverance and faith in persecution.',
      '2 Thessalonians 1:6–7 (BSB) — God will repay with affliction and give relief.',
      '2 Thessalonians 2:15 (BSB) — Stand firm and hold to the teachings.',
      '2 Thessalonians 3:3 (BSB) — The Lord is faithful and will strengthen you.',
    ],
    christConnection: 'Christ will be revealed from heaven as righteous Judge and glorified in His saints, so believers stand firm until He comes.',
  },
  {
    bookName: '1 Timothy',
    author: 'Paul',
    keyTheme: 'Sound doctrine and ordered church life',
    dateWritten: 'Approximately AD 62–64',
    locationWritten: 'Macedonia',
    mainThemes: ['Sound doctrine', 'Church leadership', 'Prayer and worship', 'Godliness with contentment', 'Guarding the faith'],
    keyPeople: ['Paul', 'Timothy', 'Hymenaeus', 'Alexander'],
    keyVerses: [
      '1 Timothy 2:5 (BSB) — One mediator between God and humanity.',
      '1 Timothy 3:15 (BSB) — The church is the pillar and foundation of the truth.',
      '1 Timothy 4:12 (BSB) — Set an example in speech, conduct, love, faith, and purity.',
      '1 Timothy 6:6 (BSB) — Godliness with contentment is great gain.',
    ],
    christConnection: 'The one mediator between God and humanity is the man Christ Jesus, who gave Himself as a ransom for all.',
  },
  {
    bookName: '2 Timothy',
    author: 'Paul',
    keyTheme: 'Endure suffering, guard the gospel, and finish faithfully',
    dateWritten: 'Approximately AD 66–67',
    locationWritten: 'Rome (prison)',
    mainThemes: ['Guarding the gospel', 'Suffering for Christ', 'Scripture', 'Faithful ministry', 'Finishing the race'],
    keyPeople: ['Paul', 'Timothy', 'Luke', 'Mark', 'Demas'],
    keyVerses: [
      '2 Timothy 1:7 (BSB) — God gives power, love, and self-discipline.',
      '2 Timothy 2:15 (BSB) — Present yourself approved, rightly handling the word of truth.',
      '2 Timothy 3:16–17 (BSB) — All Scripture is God-breathed.',
      '2 Timothy 4:7–8 (BSB) — I have fought the good fight.',
    ],
    christConnection: 'Christ Jesus abolished death and brought life and immortality to light through the gospel, and He will award the crown to all who love His appearing.',
  },
  {
    bookName: 'Titus',
    author: 'Paul',
    keyTheme: 'Grace that produces godly living in the church and the world',
    dateWritten: 'Approximately AD 62–64',
    locationWritten: 'Uncertain — possibly Nicopolis',
    mainThemes: ['Grace and good works', 'Church leadership', 'Sound doctrine', 'Godly living', 'The blessed hope'],
    keyPeople: ['Paul', 'Titus', 'Zenas', 'Apollos'],
    keyVerses: [
      'Titus 2:11–12 (BSB) — The grace of God teaches us to say no to ungodliness.',
      'Titus 2:13–14 (BSB) — Waiting for the blessed hope.',
      'Titus 3:4–5 (BSB) — He saved us by the washing of rebirth.',
      'Titus 3:8 (BSB) — Those who believe should devote themselves to good works.',
    ],
    christConnection: 'The grace of God has appeared in Christ, saving sinners and training them to live godly lives as they wait for His appearing.',
  },
  {
    bookName: 'Philemon',
    author: 'Paul',
    keyTheme: 'Reconciliation and forgiveness in Christ',
    dateWritten: 'Approximately AD 60–62',
    locationWritten: 'Rome (house arrest)',
    mainThemes: ['Forgiveness', 'Reconciliation', 'Christian brotherhood', 'Providence', 'Grace'],
    keyPeople: ['Paul', 'Philemon', 'Onesimus', 'Apphia', 'Archippus'],
    keyVerses: [
      'Philemon 6 (BSB) — Share your faith effectively in Christ.',
      'Philemon 16 (BSB) — No longer a slave but a beloved brother.',
      'Philemon 18 (BSB) — Charge it to my account.',
    ],
    christConnection: 'Paul appeals for Onesimus on the basis of Christ and offers to repay his debt, picturing the reconciliation believers receive in Christ.',
  },
  {
    bookName: 'Hebrews',
    author: 'Unknown',
    keyTheme: 'The supremacy and finality of Christ’s priesthood and covenant',
    dateWritten: 'Approximately AD 60–70',
    locationWritten: 'Unknown',
    mainThemes: ['Christ’s supremacy', 'The new covenant', 'Christ’s priesthood', 'Faith and endurance', 'Rest and perseverance'],
    keyPeople: ['Jesus', 'Melchizedek', 'Moses', 'Aaron', 'Abraham'],
    keyVerses: [
      'Hebrews 1:1–3 (BSB) — The Son is the radiance of God’s glory.',
      'Hebrews 4:12 (BSB) — The word of God is living and active.',
      'Hebrews 4:14–16 (BSB) — Let us approach the throne of grace with confidence.',
      'Hebrews 12:1–2 (BSB) — Fix your eyes on Jesus.',
    ],
    christConnection: 'Christ is the radiance of God’s glory, the great high priest, and the mediator of a better covenant, who offered Himself once for all.',
  },
  {
    bookName: 'James',
    author: 'James, the brother of Jesus',
    keyTheme: 'Faith that is lived out in practical holiness',
    dateWritten: 'Approximately AD 45–50',
    locationWritten: 'Jerusalem',
    mainThemes: ['Trials and perseverance', 'Faith and works', 'Wisdom', 'The tongue', 'Partiality', 'Prayer'],
    keyPeople: ['James', 'Abraham', 'Rahab', 'Elijah'],
    keyVerses: [
      'James 1:2–4 (BSB) — Consider it pure joy when you face trials.',
      'James 1:22 (BSB) — Be doers of the word, not hearers only.',
      'James 2:17 (BSB) — Faith without works is dead.',
      'James 5:16 (BSB) — The prayer of a righteous person is powerful.',
    ],
    christConnection: 'James calls believers to live out faith in the Lord Jesus Christ through obedience, mercy, and prayer.',
  },
  {
    bookName: '1 Peter',
    author: 'Peter',
    keyTheme: 'Living hope and holiness under suffering',
    dateWritten: 'Approximately AD 60–64',
    locationWritten: '“Babylon” (probably Rome)',
    mainThemes: ['Living hope', 'Holiness', 'Suffering for Christ', 'Submission', 'Grace under pressure'],
    keyPeople: ['Peter', 'Silas', 'Mark'],
    keyVerses: [
      '1 Peter 1:3–4 (BSB) — A living hope through the resurrection of Jesus Christ.',
      '1 Peter 1:15–16 (BSB) — Be holy in all your conduct.',
      '1 Peter 2:9 (BSB) — You are a chosen people, a royal priesthood.',
      '1 Peter 5:6–7 (BSB) — Cast all your anxiety on Him.',
    ],
    christConnection: 'Christ suffered once for sins, the righteous for the unrighteous, and by His wounds believers are healed and given a living hope.',
  },
  {
    bookName: '2 Peter',
    author: 'Peter',
    keyTheme: 'Grow in grace and guard against false teaching',
    dateWritten: 'Approximately AD 64–68',
    locationWritten: 'Uncertain — probably Rome',
    mainThemes: ['Grace and knowledge of Christ', 'False teachers', 'The day of the Lord', 'God’s promises', 'Godly living'],
    keyPeople: ['Peter', 'Noah', 'Lot', 'Balaam', 'Paul'],
    keyVerses: [
      '2 Peter 1:3–4 (BSB) — His divine power has given us everything we need.',
      '2 Peter 1:16–18 (BSB) — We were eyewitnesses of His majesty.',
      '2 Peter 2:1 (BSB) — False teachers will arise among you.',
      '2 Peter 3:8–9 (BSB) — The Lord is patient, not wanting anyone to perish.',
    ],
    christConnection: 'Christ is the Son of God and the promised King whose return is certain, so believers are to live holy and blameless lives.',
  },
  {
    bookName: '1 John',
    author: 'John the apostle',
    keyTheme: 'Assurance of eternal life through faith, love, and obedience',
    dateWritten: 'Approximately AD 85–95',
    locationWritten: 'Ephesus',
    mainThemes: ['Assurance', 'Light and darkness', 'Love for one another', 'Confessing Christ', 'Confidence in prayer'],
    keyPeople: ['John', 'Jesus', 'Cain'],
    keyVerses: [
      '1 John 1:9 (BSB) — If we confess our sins, He is faithful and just.',
      '1 John 3:16 (BSB) — This is how we know love: He laid down His life.',
      '1 John 4:9–10 (BSB) — God sent His only Son as an atoning sacrifice.',
      '1 John 5:11–13 (BSB) — Whoever has the Son has life.',
    ],
    christConnection: 'God sent His only Son as the atoning sacrifice for sins, and life is found in the Son — those who have the Son have eternal life.',
  },
  {
    bookName: '2 John',
    author: 'John the apostle',
    keyTheme: 'Walk in truth and love; reject false teaching',
    dateWritten: 'Approximately AD 85–95',
    locationWritten: 'Ephesus',
    mainThemes: ['Truth and love', 'Obedience', 'False teachers', 'Hospitality and boundaries'],
    keyPeople: ['John', 'The elect lady and her children'],
    keyVerses: [
      '2 John 4 (BSB) — Some of your children are walking in the truth.',
      '2 John 6 (BSB) — Love means walking according to His commandments.',
      '2 John 9 (BSB) — Whoever remains in the teaching has both the Father and the Son.',
    ],
    christConnection: 'The teaching of Christ must be held to: whoever remains in it has both the Father and the Son.',
  },
  {
    bookName: '3 John',
    author: 'John the apostle',
    keyTheme: 'Support faithful teachers and imitate what is good',
    dateWritten: 'Approximately AD 85–95',
    locationWritten: 'Ephesus',
    mainThemes: ['Truth and hospitality', 'Supporting missionaries', 'Church authority', 'Doing good'],
    keyPeople: ['John', 'Gaius', 'Diotrephes', 'Demetrius'],
    keyVerses: [
      '3 John 4 (BSB) — I have no greater joy than to hear my children walk in the truth.',
      '3 John 8 (BSB) — We ought to support such men.',
      '3 John 11 (BSB) — Imitate what is good.',
    ],
    christConnection: 'John commends those who walk in the truth and support the work of the gospel for the sake of the name of Christ.',
  },
  {
    bookName: 'Jude',
    author: 'Jude, the brother of James',
    keyTheme: 'Contend for the faith once for all delivered to the saints',
    dateWritten: 'Approximately AD 65–80',
    locationWritten: 'Unknown',
    mainThemes: ['Contending for the faith', 'False teachers', 'God’s judgment', 'Preservation in Christ', 'Mercy'],
    keyPeople: ['Jude', 'Michael', 'Enoch', 'Cain', 'Balaam', 'Korah'],
    keyVerses: [
      'Jude 3 (BSB) — Contend earnestly for the faith once for all delivered.',
      'Jude 20–21 (BSB) — Build yourselves up in your most holy faith.',
      'Jude 24–25 (BSB) — He is able to keep you from stumbling.',
    ],
    christConnection: 'Jude points to Jesus Christ as the one who keeps believers from stumbling and presents them blameless before His glory.',
  },
];

// Whole-book notes that the extractor turned into a range-less duplicate of the
// first chapter section: give them a real heading and the full chapter range.
const wholeBookNotes = [
  'Psalms',
  'Proverbs',
  'Ecclesiastes',
  'Song of Solomon',
  'Lamentations',
  'Obadiah',
];

const admin = await prisma.systemUser.findUnique({
  where: { email: DEFAULT_ADMIN_EMAIL },
  select: { id: true },
});
const adminId = admin?.id || null;
if (!adminId) {
  throw new Error(`Default admin ${DEFAULT_ADMIN_EMAIL} was not found; cannot attribute content`);
}

let updatedMetadata = 0;
for (const entry of metadata) {
  const existing = await prisma.bookPrologue.findUnique({ where: { bookName: entry.bookName } });
  if (!existing) {
    console.warn(`skip ${entry.bookName}: no prologue row`);
    continue;
  }
  const genericTitle = !existing.title?.trim() || existing.title.trim() === `${entry.bookName} overview`;
  const data = {
    author: entry.author,
    keyTheme: entry.keyTheme,
    dateWritten: existing.dateWritten || entry.dateWritten,
    locationWritten: existing.locationWritten || entry.locationWritten,
    mainThemes: existing.mainThemes?.length ? existing.mainThemes : entry.mainThemes,
    keyPeople: existing.keyPeople?.length ? existing.keyPeople : entry.keyPeople,
    keyVerses: existing.keyVerses?.length ? existing.keyVerses : entry.keyVerses,
    christConnection: existing.christConnection || entry.christConnection,
    ...(genericTitle
      ? { title: defaultOverviewTitle({ bookName: entry.bookName, keyTheme: entry.keyTheme }) }
      : {}),
    ...(existing.createdBy ? {} : { createdBy: adminId }),
    ...(existing.updatedBy ? {} : { updatedBy: adminId }),
  };
  console.log(`${dryRun ? 'would update' : 'update'} ${entry.bookName}`);
  if (!dryRun) {
    await prisma.bookPrologue.update({ where: { bookName: entry.bookName }, data });
  }
  updatedMetadata += 1;
}

let updatedSections = 0;
for (const bookName of wholeBookNotes) {
  const row = await prisma.bookPrologue.findUnique({ where: { bookName } });
  const structure = Array.isArray(row?.structure) ? [...row.structure] : [];
  const first = structure[0];
  if (!first || String(first.range || '').trim() || first.title !== bookName) continue;
  const range = row.chapters ? `1–${row.chapters}` : '';
  structure[0] = { ...first, range, title: `${bookName} — How This Book Is Organised` };
  console.log(`${dryRun ? 'would fix' : 'fix'} whole-book section for ${bookName}`);
  if (!dryRun) {
    await prisma.bookPrologue.update({ where: { bookName }, data: { structure } });
  }
  updatedSections += 1;
}

// The closing "Overall Progression" section covered the whole book but stored no
// range, so the editor showed an empty Chapter range next to a filled title and
// events. Give it the book's full chapter range.
let updatedOverall = 0;
for (const row of await prisma.bookPrologue.findMany({ select: { bookName: true, chapters: true, structure: true } })) {
  if (!row.chapters || !Array.isArray(row.structure)) continue;
  const fullRange = row.chapters === 1 ? '1' : `1–${row.chapters}`;
  let changed = false;
  const structure = row.structure.map(section => {
    if (!section || typeof section !== 'object') return section;
    const range = String(section.range || '').trim();
    const isOverall = /^Overall Progression/i.test(String(section.title || ''));
    // Fill a missing range on the closing summary section, and tidy the
    // redundant "1–1" that single-chapter books would otherwise show.
    const needsFill = isOverall && !range;
    const needsTidy = row.chapters === 1 && range === '1–1';
    if (!needsFill && !needsTidy) return section;
    changed = true;
    return { ...section, range: isOverall ? fullRange : '1' };
  });
  if (!changed) continue;
  console.log(`${dryRun ? 'would fill' : 'fill'} overall range for ${row.bookName} (1–${row.chapters})`);
  if (!dryRun) {
    await prisma.bookPrologue.update({ where: { bookName: row.bookName }, data: { structure } });
  }
  updatedOverall += 1;
}

// Any remaining row without a creator is attributed to the default admin.
const attribution = dryRun
  ? await prisma.bookPrologue.count({ where: { createdBy: null } })
  : (
      await prisma.bookPrologue.updateMany({
        where: { createdBy: null },
        data: { createdBy: adminId, updatedBy: adminId },
      })
    ).count;

const rows = await prisma.bookPrologue.findMany({ select: { bookName: true, author: true, keyTheme: true, chapters: true } });
const incomplete = rows.filter((row) => !row.author?.trim() || !row.keyTheme?.trim() || !row.chapters);

console.log(JSON.stringify({
  dryRun,
  metadataUpdated: updatedMetadata,
  sectionsFixed: updatedSections,
  overallRangesFilled: updatedOverall,
  attributedRows: attribution,
  total: rows.length,
  incomplete: incomplete.map((row) => row.bookName),
}, null, 2));

await prisma.$disconnect();
