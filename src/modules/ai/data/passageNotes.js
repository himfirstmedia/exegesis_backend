import { genesisNotes } from './genesisNotes.js';

const notes = {
  'Exodus 20:20': ['Moses said', 'Moses distinguishes panic from reverence for God that restrains sin.'],
  'Esther 2:15': ['turn came', 'When her opportunity arrives, Esther relies on Hegai’s advice.'],
  '2 Timothy 3:11': ['out of them all', 'Paul credits the Lord with delivering him through each persecution he names.'],
  '2 Timothy 4:3': ['their own desires', 'The listeners choose teachers who satisfy their preferences rather than challenge them.'],
  'Galatians 2:9': ['perceived the grace', 'Recognizing God’s grace in Paul’s ministry leads the leaders to welcome him as a partner.'],
  '1 Samuel 8:11': ['horsemen', 'Service as riders and runners illustrates the demands a king will place on families.'],
  '1 Peter 1:12': ['reported to you', 'The gospel messengers bring their hearers the news the prophets anticipated.'],
  'Ezekiel 8:2': ['color of amber', 'Ezekiel uses the glow of amber to describe the brightness above the waist.'],
  'Ezekiel 14:16': ['as I live', 'The Lord swears by His own life that these men could save only themselves.'],
  'Amos 2:8': ['wine of the condemned', 'Wine obtained at the expense of those penalized is consumed in a place of worship.'],
  'Ecclesiastes 2:6': ['water pools', 'The pools supplied irrigation for the trees, showing the scale of the undertaking.'],
  '2 Corinthians 2:9': ['put you to the test', 'Paul’s earlier letter tested the extent of the Corinthians’ obedience.'],
  'Deuteronomy 8:1': ['careful to observe', 'The command calls for deliberate obedience as Israel prepares to enter the land.'],
  '2 Corinthians 3:9': ['exceeds much more', 'Paul contrasts the glory of a ministry that condemns with the greater glory of one that brings righteousness.'],
  'Numbers 1:1': ['tabernacle of meeting', 'The tabernacle locates God’s address to Moses within Israel’s camp at Sinai.'],
  'Isaiah 3:7': ['neither food nor clothing', 'The man points to his own empty household to explain why he cannot govern others.'],
  'Proverbs 8:2': ['paths meet', 'Wisdom takes a public position where travelers must choose their direction.'],
  'Judges 7:21': ['cried out and fled', 'The enemy’s noisy flight contrasts with the Israelites standing in place.'],
  'Micah 2:8': ['those who trust you', 'The victims pass by unsuspectingly, making the robbery a betrayal of trust.'],
  'Philippians 1:12': ['things which happened', 'Paul measures his circumstances by their effect on the spread of the gospel.'],
  'Philippians 3:21': ['subdue all things', 'Christ’s authority over all things grounds the promise that He can transform our bodies.'],
  'Philippians 4:11': ['whatever state', 'Paul describes contentment as something learned across changing circumstances.'],
  'Titus 1:11': ['whole households', 'The harm extends to entire families, which explains the urgency of stopping these teachers.'],
  'Jonah 1:11': ['growing more tempestuous', 'The worsening storm makes the sailors’ question increasingly urgent.'],
  'Job 6:10': ['would exult', 'Even in anguish Job finds comfort in having remained faithful to the Holy One’s words.'],
  'Job 15:23': ['bread', 'Eliphaz pictures insecurity through the desperate search for the next meal.'],
  'Judges 14:12': ['Samson said', 'Samson sets a time limit and a prize, turning the riddle into a wager.'],
  'Joshua 10:7': ['people of war', 'Joshua brings his fighting force, including its most distinguished warriors.'],
  'Judges 17:9': ['Micah said', 'Micah’s question reveals that the traveling Levite is looking for a home.'],
  'Joshua 17:15': ['too confined', 'Joshua turns the complaint about limited space into a challenge to clear more land.'],
  'Philemon 1:9': ['rather appeal', 'Paul chooses a personal appeal grounded in love rather than issuing an order.'],
  'Philemon 1:14': ['without your consent', 'Paul leaves the decision to Philemon so that his kindness can be voluntary.', 'wanted to do nothing'],
  'Nahum 2:1': ['strengthen your flanks', 'The rapid commands convey the urgency of preparing for an approaching attack.'],
  'Joel 3:21': ['guilt of bloodshed', 'The NKJV frames the promise as acquittal from bloodguilt and connects it with the Lord’s presence in Zion.'],
  'Malachi 1:13': ['bring an offering', 'The ironic exclamation exposes the gulf between professed worship and the damaged gifts presented.'],
  'Malachi 2:11': ['holy institution', 'The charge of profanation connects Judah’s marriages with disloyalty to the Lord.'],
  'Leviticus 7:10': ['as much as the other', 'The priests share these offerings equally whether the grain is dry or mixed with oil.'],
  'Numbers 32:31': ['children of Reuben', 'The two tribes answer together and accept the obligation as a command from the Lord.'],
  'Leviticus 11:37': ['to be sown', 'The ruling preserves the clean status of seed intended for planting.'],
  'Leviticus 13:55': ['continues eating away', 'The priest’s second inspection establishes that persistent damage requires burning even without visible spread.', 'examine the plague'],
  'Leviticus 20:5': ['harlotry with Molech', 'The language of sexual unfaithfulness portrays participation in Molech worship as betrayal of God.'],
};

export function passageNote(record) {
  if (!record || Number(record.verseEnd) > Number(record.verseNumber)) return;
  const ref = `${record.chapter}:${record.verseNumber}`;
  return record.bookName === 'Genesis' ? genesisNotes[ref] : notes[`${record.bookName} ${ref}`];
}
