import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findAnswer, gradeRarity, normalize, rarityProfile } from '../gameplay.mjs';
import { openAIJudge } from '../opponent.mjs';
import { questions } from '../questions.mjs';

test('aliases are canonical, transposed letters suggest a correction, and unrelated inputs get none', () => {
  const bank = questions.find((q) => q.id === 'homegrown');
  assert.equal(findAnswer(bank, 'Love Bonito').match, 'Love, Bonito');
  assert.equal(findAnswer(bank, 'Supabase Pte Ltd').match, 'Supabase');
  assert.deepEqual(findAnswer(bank, 'Carouslel'), { match: null, suggestions: ['Carousell'] });
  assert.deepEqual(findAnswer(bank, 'totally unknown'), { match: null, suggestions: [] });
});

test('rarity is driven by prior player counts and duplicates in the current room', () => {
  const bank = questions.find((q) => q.id === 'homegrown');
  const common = normalize('Carousell');
  const rare = normalize('Singtel');
  const profile = rarityProfile(bank, [{ answer: common, picks: 20 }, { answer: rare, picks: 1 }]);
  const room = new Map([[common, 3], [rare, 1]]);
  const commonPick = gradeRarity(profile, common, room);
  const rarePick = gradeRarity(profile, rare, room);
  assert.equal(rarePick.sampleSize, 21);
  assert.equal(rarePick.observed, 1);
  assert.ok(rarePick.bonus > commonPick.bonus);
  assert.equal(gradeRarity(profile, 'unknown', room), null);
});

test('curated deep cuts keep their bonus until someone else in the room picks them', () => {
  const company = questions.find(({ id }) => id === 'homegrown');
  const singlish = questions.find(({ id }) => id === 'singlish');
  for (const [question, label] of [[company, 'Supabase'], [singlish, 'Jiak kantang']]) {
    const key = normalize(label);
    const profile = rarityProfile(question, [{ answer: key, picks: 1 }]);
    const solo = gradeRarity(profile, key, new Map([[key, 1]]));
    assert.equal(solo.label, 'Deep cut');
    assert.equal(solo.bonus, 4);
    assert.equal(solo.curated, true);
    const shared = gradeRarity(profile, key, new Map([[key, 2]]));
    assert.ok(shared.bonus < 4);
  }
});

test('an unfamiliar answer is judged as data and can contribute to rarity', async () => {
  const bank = questions.find((question) => question.id === 'hawker-dishes');
  assert.equal(findAnswer(bank, 'Egg prata').match, 'Roti prata');
  const answer = 'Mee hoon kueh';
  assert.equal(findAnswer(bank, answer).match, null);
  const verdict = await openAIJudge({
    key: 'test-only', model: 'gpt-5-mini', question: bank, answer, timeout: 300,
    request: async (_url, { body }) => {
      const data = JSON.parse(body);
      assert.equal(JSON.parse(data.input).guess, answer);
      assert.equal(data.store, false);
      assert.equal(data.text.format.strict, true);
      return new Response(JSON.stringify({
        output: [{ content: [{ type: 'output_text', text: JSON.stringify({ verdict: 'accept', label: answer }) }] }],
      }));
    },
  });
  assert.equal(verdict.verdict, 'accept');
  const key = normalize(verdict.label);
  const profile = rarityProfile(bank, [], [key]);
  assert.ok(gradeRarity(profile, key, new Map([[key, 1]])));
});
