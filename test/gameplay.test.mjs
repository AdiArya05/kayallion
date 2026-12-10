import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findAnswer, gradeRarity, normalize, rarityProfile } from '../gameplay.mjs';
import { openAIChoice, openAIJudge } from '../opponent.mjs';
import { questions } from '../questions.mjs';

test('aliases are canonical, transposed letters suggest a correction, and unrelated inputs get none', () => {
  const bank = questions.find((q) => q.id === 'homegrown');
  assert.equal(findAnswer(bank, 'Love Bonito').match, 'Love, Bonito');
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

test('the OpenAI adapter supplies only the prompt and shortlist, and rejects out-of-range picks', async () => {
  const reply = (text) => new Response(JSON.stringify({ output: [{ content: [{ type: 'output_text', text }] }] }));
  const options = ['Singtel', 'Carousell'];
  const result = await openAIChoice({
    key: 'test-only', model: 'gpt-5-mini', prompt: 'Choose a Singapore company.',
    options, timeout: 300, request: async (url, data) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      assert.equal(data.headers.Authorization, 'Bearer test-only');
      const request = JSON.parse(data.body);
      assert.equal(request.model, 'gpt-5-mini');
      assert.equal(request.store, false);
      assert.match(request.input, /2\. Carousell/);
      return reply('2');
    },
  });
  assert.equal(result, 'Carousell');
  assert.equal(await openAIChoice({
    key: 'test-only', model: 'gpt-5-mini', prompt: 'Choose.', options, timeout: 300,
    request: async () => reply('11'),
  }), null);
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
