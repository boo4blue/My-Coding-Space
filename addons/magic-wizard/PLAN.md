# Circle magic: the plan

This is the live plan. It shows what is built, and what comes next.

## Where the add-on is now (FIX 1.15.1)

- Ten chalk runes: `F` flame, `I` ice, `M` mending, `O` moon, `W` wind, `G` weight, `P` gate, `S` spirit, `L` storm, `V` void.
- A circle has one centre, 1 to 9 rings, and one of 5 shapes. Ring order is the program.
- 3 of one rune seals the circle, 5 makes a grand seal.
- Circles are saved in the world, with their words, names, prices, size and material.
- Every rune leaves a mark on the body it touches. Two different marks make a combo: 12 named pairs, and a fallback for the rest.
- Four spells, a wand, a mana bar, a rabbit, a kit, ten chalks and the Word Quill.
- EMC: every item has a value, kept in a world scoreboard. Shapes, spells and the `emc` price word spend it.
- Sigils: a `#name` that spells, circles, marks and the star shape can ask for.
- Body words: `calm`, `follow` and `guard` in a nether circle.
- A circle is drawn in chalk on the blocks, not in the air.
- A tap on chalk opens a storage screen: the chalk you carry at the bottom, its sigils, nine slots under the drawn circle, and the finished circle on the block you look at.

## The word system as built

A circle is a **sentence**. Its rings are its **words**.

| Kind | Words | What it does |
|---|---|---|
| Rune | F I M O W G P S L V | the element of one ring |
| Direction | ground, sky, forward, backward, left, right, up, down, diagonal, inward, outward, all | where the ring works |
| Number | 1 to 9, and -1 to -9 | how far, or the other way |
| Repeat | x2, x3 | how many times |
| Target | and, not | players too; invert wind and weight |
| Strength | weak, strong, mighty | 0.5, 2, 3 times the power |
| Size | tiny, small, large, huge | 0.6, 0.8, 1.5, 2 times the width of the circle |
| Material | chalk, ash, salt, ink, bone, nether | power, life, and who it may touch |
| Body | calm, follow, guard | what a ring does to a mob; nether only |
| Price | mana, blood, item, soul, emc | what the ring pays each second |
| Shape | circle, square, hexagon, octagon, star | first word, or `magic:shape` |

Example: `circle F up 3 x2` reads "flame, upward, 3 blocks, twice".

Strength and price multiply, and the power stops at 6.

## Sigils (FIX 1.10.0, marks in 1.11.0)

- `#name` names the whole circle. One to twelve letters or digits.
- `/scriptevent magic:sigil name` learns and holds a name. A new name costs 100 EMC for each letter, at least 300 and at most 1200.
- `/scriptevent magic:sigil` shows the names you know. `/scriptevent magic:unsigil` holds none.
- A named circle only works while its owner holds that name. Otherwise it waits and says so.
- Spells need names: Star Fall needs `#star`, Rune Ring needs `#ring`, Aegis Ward needs `#ward`. Spark Bolt is free.
- The star shape needs `#star`.
- A mark can carry the name of the circle that left it. A pair with a name only reacts for the player who holds that name. A pair with no name reacts as before.
- `magic:marks` shows the name beside each mark.

## Body and nether words (FIX 1.12.0)

- `calm`: the mob stops fighting, loses its bad effects and mends for three seconds.
- `follow`: the mob walks after the player who drew the circle, for one minute, at 2.5 blocks a second while it is 3 to 32 blocks away.
- `guard`: the mob turns on the nearest monster and gets strength and speed.
- `nether` material: power 1.5, half life, and takes 1 blaze powder when the circle is drawn. The body words only work in a nether circle.
- `/scriptevent magic:bodies` lists the three words.

## The chalk on the blocks (FIX 1.12.1)

- The rings used to be puffs of dust in the air. Now each ring puts a line of chalk marks on the top of the blocks under it.
- One block, `magic:chalk_mark`, holds the colour of every rune in a state, so all ten runes share one block type. It has no collision box and no selection box.
- The block is a flat sheet in a cell that must be empty. The script finds the cell with a downward ray (`getBlockFromRay`) that skips plants and water. A wall, a chest or a plant is never covered.
- The marks go down 24 at a time, so a full circle is drawn in about a second, not in one heavy tick.
- A circle saves its mark cells as short offsets from its middle, so the chalk can be taken off the blocks after a reload. A cell that holds anything else is left alone.
- `magic:erase` and `magic:clear` now take the chalk off the blocks too. So does the end of a circle.
- The only thing left in the air is a slow gold glow in the middle.
- Limits: a mark sits on the top of a block, so a slab or a stair can leave a small gap under it. A steep wall gets its marks on top of the wall, or none.

## The Chalk Book (FIX 1.13.0, one chalk one book in 1.14.0)

- A tap on chalk opens a Bedrock form. It is the same menu system as the wand's spell book, so it works on a phone.
- Each chalk has its own colour, its own element and its own book. The book of the flame chalk places flame rings only.
- The board shows nine cells. A tap on an empty cell places a ring in that cell; a tap on a ring picks it, and the word buttons change the picked ring.
- Bedrock forms have no drag and drop. A tap does the placing and the moving.
- `Draw with blood` turns on the blood material (bone). It needs a bone in the bag and takes 4 health to draw.
- The ready-made circles are filtered to the chalk in the hand. All ten are one tap away.
- `Place it on the block you look at` draws the circle on the one block in the middle of the screen, not on the block under your feet.
- Magic holds the six materials and the five prices, with the cost on each button. Blood needs more than 6 health; equivalent exchange needs 100 EMC in the store; the item price needs an item in the off hand.

## One mark on the tapped block (FIX 1.14.0)

- The circle used to put a line of chalk marks on every block under the ring. Now it puts one mark, on the block the chalk was used on.
- The script finds that block with `getBlockFromRay` along the way the player looks, so the mark lands on the block in the middle of the screen.
- The mark takes the colour of the first ring. The other rings and the words still decide what the circle does and how wide it works.
- The save keeps the mark cell as an offset, so the chalk comes off the right block after a reload.
- A cell that holds anything else is left alone, so a player build is never removed.

## The storage screen (FIX 1.15.0)

- The book has five tabs: Circle, Sigils, Chalk, Words and Magic. Each tab is one page, and the tab row is the first row of every page.
- Every slot button and every chalk button shows the picture of its chalk, taken from the item icon.
- The Chalk tab lists every chalk in the bag with its count. Tap one and its book opens on the Circle page.
- The Sigils tab lists the ten sigils. Tap one and the next empty slot takes it, so one circle can hold rings of different elements.
- The Circle page draws the circle over the slots: nine lines, the colour and the name of each ring, and a marker on the picked ring.
- Nine slot buttons follow the drawing. An empty slot shows the sigil that will go in; a full slot picks its ring.
- The Words tab changes the picked ring: where it works, how hard, how wide, the material and the price.
- The Circle page keeps only the rings, the chalk, the sigil and the code, so it fits a phone screen.
- Bedrock forms hold buttons and text only. The slots are buttons and the circle is text, so there is no drag and no real chest screen.

## What comes next

### Phase: the nether summons (1.15.2)
- A nether circle that summons a nether mob, and the words to send it home.

### Phase: potions (1.16.0)
- Potion words: speed, strength, slow falling, night vision, fire resistance, water breathing, poison, wither, weakness.
- They need the lapis material word.

### Phase: world words (1.17.0)
- Words that change the ground: place, remove, light, water, fire, grow, freeze, melt.
- Hard caps: 64 blocks for each cast, 3 blocks high, and a list that can never be touched (bedrock, chests, spawners, signs, doors, beds).
- A confirm step the first time, and `/scriptevent magic:world off`.

### Phase: the book and polish (1.18.0)
- A page in the grimoire that lists every word, combo and sigil you have found.
- A light mode for phones: one ring instead of nine.
- A balance pass on mana, power, EMC and the cap.

## Rules that apply to every phase

- **One version, one release.** The pack names keep the fix number.
- **Saved circles stay saved.** Anything new goes into the same save, and old saves still load.
- **Marks, seals and shapes keep working.** An unknown word gives a message, not a crash.
- **Every new file gets a check** in `tools/check-addon.mjs`.
- **The game must stay playable on a phone.** Particle budget, mana, a cap on entities.
- **No new model unless it earns its place.** Items first, entities later.

## What Bedrock cannot do

- No picture drawn on the screen by a pack. Menus are Bedrock forms and the action bar.
- No more than nine rings: each ring costs particles.
- No way to know which face of a block you tapped. The mark goes in the cell on top of the block you look at.
- Menus have no drag and drop. A tap places a ring on the board, and a tap picks it.
