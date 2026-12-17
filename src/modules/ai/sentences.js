// Shared by the offline trainer and the reader. Keep complete sentences in
// source order: neither a word budget nor a score may split a negation.
const segmenter = new Intl.Segmenter('en', { granularity: 'sentence' });
export const words = text => text.trim().split(/\s+/).filter(Boolean).length;
export const terms = text => new Set(text.toLowerCase().match(/[a-z]{3,}/g)?.filter(
  word => !/^(the|and|for|that|from|with|are|this|was|his|has|its|not|but|who|our|how|verse)$/.test(word),
));

export function similarity(a, b) {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const term of a) if (b.has(term)) shared++;
  return 2 * shared / (a.size + b.size);
}

export function candidates(text, scripture) {
  const clean = text.replace(/^Practical Introduction(?: to (?:the )?Verse)?\s*[:\n]\s*/i, '')
    .replace(/^(?:Application|Explanation|Final Thoughts):\s*/i, '').replace(/\s+/g, ' ').trim();
  const sentences = Array.from(segmenter.segment(clean), s => s.segment.trim()).slice(0, 80);
  const verse = terms(scripture);
  const topic = terms(clean);
  return sentences.map((sentence, i) => {
    const tokens = terms(sentence);
    const length = words(sentence);
    const dependent = /^(it|its|he|his|she|her|they|their|these|this (?!verse|passage)|therefore|however|yet|instead|thus|also|but|so)\b/i.test(sentence);
    const features = [
      1, Number(i === 0), Number(i === sentences.length - 1), 1 / (1 + i),
      similarity(tokens, verse), similarity(tokens, topic), Math.min(length / 40, 1),
      Number(dependent), Number(/\b(you|your|believers|we|us|our)\b/i.test(sentence)),
      Number(/\d+:\d+/.test(sentence)),
    ];
    return { sentence, length, tokens, features, dependent };
  });
}

export const predict = (features, weights) =>
  features.reduce((sum, value, i) => sum + value * weights[i], 0);

export function summarize(text, scripture, profile, passage) {
  if (!text?.trim()) return text;
  const rows = candidates(text, scripture);
  const scores = rows.map(row => predict(row.features, profile.weights));
  let best = -Infinity;
  let selection = '';
  // Score contiguous windows instead of splicing unrelated sentences.
  for (let start = 0; start < rows.length; start++) {
    if (start && rows[start].dependent) continue;
    let count = 0;
    let relevance = 0;
    for (let end = start; end < rows.length; end++) {
      count += rows[end].length;
      relevance += scores[end];
      if (count > profile.high && end > start) break;
      const distance = Math.abs(count - profile.target) / profile.target;
      const window = rows.slice(start, end + 1).map(row => row.sentence).join(' ');
      const score = relevance / (end - start + 1) - 0.18 * distance +
        (passage ? 0.16 * passage.coverage(window) : 0);
      if (score > best) {
        best = score;
        selection = window;
      }
    }
  }
  return selection || text;
}
