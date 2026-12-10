# Sea Lion

Sea Lion is a Singapore trivia game set in an exposed lift at Marina Bay Sands. Players start at the SkyPark and answer six questions about homegrown companies, food, places, customs, and civic history. The rarer the answer, the further the lift descends.

## Run locally

Use Node.js 24 or later.

```sh
npm install
npm start
```

Open [Sea Lion](http://localhost:4173). **Play solo** starts immediately. To play together, select **Host a room** and share the room link or QR with people on the same Wi-Fi. The server prints its LAN address at startup. The leaderboard keeps separate solo and multiplayer records.

## OpenAI opponent

To enable the OpenAI opponent, use a replacement project key configured privately as `OPENAI_API_KEY` in your environment or in the ignored `.env.local` file next to `package.json`. Restart the server after saving it. Use restricted local file permissions if saving it to disk. `OPENAI_MODEL` is optional and defaults to `gpt-5-mini`.

The server sends the question and a verified shortlist to the [OpenAI Responses API](https://developers.openai.com/api/reference/resources/responses/methods/create). The opponent locks in a pick before the round opens. The server also sends unfamiliar guesses to OpenAI for adjudication. The key stays on the server. House Bot plays when the key is unavailable or the opponent request fails. Set `SEA_LION_OPPONENT=house` to use the offline opponent and local answer bank.

## Answer matching and rarity

Confirmed spellings and aliases resolve to the same answer. A likely correction fills the field for confirmation while the clock keeps running. A wrong guess leaves the round open. A room host can review an answer that needs a manual check.

A correct answer earns two points, plus up to four for rarity. A correct answer nobody else in the room chose adds two more. An answer different from the bot’s pick adds one. Each correct answer moves the lift down two floors, plus two floors per rarity point, with a stop at Level 01. A missed answer leaves the lift at its current landing. Rarity starts from a curated estimate and shifts toward actual answer counts from completed rides. Duplicates in a live round also reduce that answer’s rarity. The estimate and previous pick counts are visible in the reveal.

`PORT` changes the listening port. `SEA_LION_DATA_DIR` selects the SQLite location.

## Supabase

Completed scores and canonical answer counts sync to the [Sea Lion project](https://supabase.com/dashboard/project/qcngdflnqpvagehglphi). Local rooms use SQLite, and finished rides queue for retry when Supabase is unavailable. Vercel rooms use Supabase and store hashed player access keys. `SEA_LION_SUPABASE_PROJECT`, `SEA_LION_DATABASE_HOST`, and `SEA_LION_DATABASE_PASSWORD` configure the connection through the server environment.

```sh
npm test
```

## Artwork

ImageGen created the original Marina Bay landscape in `public/assets/mbs-exterior.png`. The game draws the shaft and moving cabin over it.

Image prompt

> Create original pixel-art game artwork for SEA LION, a Singapore trivia game. SCREEN COMPOSITION IS CRITICAL: tall portrait scene, with the entire unmistakable Marina Bay Sands hotel in a single image, seen from OUTSIDE across the bay as a vintage 16-bit rooftop-to-waterfront game environment. The roof deck shaped like a ship spans three towers and is clearly in frame near y=14%; all three towers extend down to the clearly visible podium and promenade at y=84%. Camera is straight-on across the bay at an elevated architectural elevation, minimal perspective converging lines. The central tower is centered at x=50%. Put a narrow, continuous perfectly vertical elevator guide rail/gap in the center of that tower, centered x=50%, behind its windows or attached to the facade, about 8% image width, starting at height 17% and extending to the base at 83%. Leave the rail EMPTY; the game will overlay the illuminated external lift car as a moving sprite. Use classic chunky pixel clusters, stepped edges, strongly quantized colors, no smooth illustration. Show a twilight Singapore atmosphere with rich navy and indigo sky, periwinkle clouds, apricot and pale gold illuminated windows, plum-blue towers, cyan reflections. ArtScience Museum silhouette near podium on left, some far green Supertree silhouettes on the right, quiet dark bay strip below. Include small windows in neat rows, recognizable architecture, tasteful pixel dithering on sky and water. Stylized flat architectural side-view with an exciting retro adventure feeling. No in-game interface, NO lettering, no numbers, no visible cars on the rails, no watermarks. Full bleed.
