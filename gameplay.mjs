export function normalize(value) {
  return String(value ?? '').normalize('NFKD').replace(/\p{Mark}/gu, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[^\p{Letter}\p{Number}]/gu, '');
}

function distance(a, b) {
  let older;
  let previous = Array.from({ length: b.length + 1 }, (_, n) => n);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(next[j - 1] + 1, previous[j] + 1, previous[j - 1] + Number(a[i - 1] !== b[j - 1]));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        next[j] = Math.min(next[j], older[j - 2] + 1);
      }
    }
    older = previous;
    previous = next;
  }
  return previous[b.length];
}

export function findAnswer(question, input) {
  const key = normalize(input);
  if (!key) return { match: null, suggestions: [] };
  const bank = question.answers.map(({ label, aliases }) => ({
    label, names: [label, ...aliases].map(normalize),
  }));
  const exact = bank.find(({ names }) => names.includes(key));
  if (exact) return { match: exact.label, suggestions: [] };
  if (key.length < 4) return { match: null, suggestions: [] };

  const tolerance = key.length >= 12 ? 3 : key.length >= 7 ? 2 : 1;
  const suggestions = bank.map(({ label, names }) => {
    const offsets = names.filter((name) => name.length >= 4 && Math.abs(name.length - key.length) <= tolerance)
      .map((name) => distance(key, name));
    return { label, offset: offsets.length ? Math.min(...offsets) : Infinity };
  }).filter((item) => item.offset <= tolerance)
    .sort((a, b) => a.offset - b.offset)
    .slice(0, 3)
    .map((item) => item.label);
  return { match: null, suggestions };
}

export function rarityProfile(question, previousRows = [], newKeys = []) {
  const curated = question.answers.map(({ label }) => normalize(label));
  const niche = new Set(question.answers.filter((answer) => answer.niche).map(({ label }) => normalize(label)));
  const bank = [...new Set([...curated, ...previousRows.map(({ answer }) => answer), ...newKeys])];
  const counts = new Map(previousRows.map(({ answer, picks }) => [answer, picks]));
  const weights = bank.map((_, index) => ((index < curated.length ? index : 7) + 3) ** -1.15);
  const sum = weights.reduce((total, value) => total + value, 0);
  return {
    sampleSize: bank.reduce((total, key) => total + (counts.get(key) || 0), 0),
    choices: Object.fromEntries(bank.map((key, i) => [key, {
      prior: weights[i] / sum,
      observed: counts.get(key) || 0,
      ...(niche.has(key) ? { niche: true } : {}),
    }])),
  };
}

export function gradeRarity(profile, key, currentCounts) {
  if (!profile || !Object.hasOwn(profile.choices, key)) return null;
  const bankSize = Object.keys(profile.choices).length;
  const roomSample = [...currentCounts.values()].reduce((sum, count) => sum + count, 0);
  const priorWeight = Math.max(.6, 4 / (1 + profile.sampleSize / 5));
  const { prior, observed, niche } = profile.choices[key];
  // Keep a small editorial prior for new questions. The share increasingly reflects
  // actual canonical answers as more people play. A duplicated room answer gets
  // more weight than a player's own single submission.
  const current = Math.max(0, (currentCounts.get(key) || 1) - 1);
  const denominator = priorWeight + profile.sampleSize + Math.max(0, roomSample - 1);
  const relative = Math.min(16, bankSize) * (prior * priorWeight + observed + current) / denominator;
  const curated = niche && current === 0;
  const tier = curated ? 4 : relative >= 1.35 ? 0 : relative >= .8 ? 1 : relative >= .44 ? 2 : relative >= .22 ? 3 : 4;
  return {
    label: ['Popular', 'Familiar', 'Uncommon', 'Rare', 'Deep cut'][tier],
    bonus: tier,
    observed,
    sampleSize: profile.sampleSize,
    ...(curated ? { curated: true } : {}),
  };
}
