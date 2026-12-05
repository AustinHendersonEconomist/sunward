/* Sunward seasonal foraging calendar.
 *
 * A STATIC "what is commonly in season around here this month" list: the
 * plants below are widespread in the habitats named, but nothing here claims
 * that any one walk has them. Months are 1-12; "north" covers the North
 * Island plus Nelson/Marlborough, "south" the rest of the South Island, where
 * fruit runs a few weeks later. southLimit (latitude) trims plants that do
 * not grow far south. Deliberately left out: anything in the carrot family
 * (deadly hemlock lookalikes), fungi, shellfish (biotoxin closures), karaka.
 *
 * habitats: "open" (track edges, scrub, paddock margins), "bush", "water"
 * (stream and lake edges), "coast". */

"use strict";

const Forage = (() => {
  const ALL = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

  const ITEMS = [
    { name: "Elderflower", emoji: "🌼", habitats: ["open", "water"],
      north: [10, 11, 12], south: [11, 12, 1],
      tip: "Flat creamy flower heads on a woody shrub. Hemlock has similar umbrella flowers on a soft, purple-blotched stem, and it is deadly." },
    { name: "Elderberries", emoji: "🫐", habitats: ["open", "water"],
      north: [2, 3, 4], south: [2, 3, 4],
      tip: "Cook them first: raw berries, leaves and stems make you sick." },
    { name: "Blackberries", emoji: "🫐", habitats: ["open"],
      north: [12, 1, 2, 3], south: [1, 2, 3, 4],
      tip: "Often sprayed along tracks and roads, so skip brown or dying canes." },
    { name: "Watercress", emoji: "🌱", habitats: ["water"],
      north: ALL, south: ALL,
      tip: "Cook it. Streams that run through farmland can carry liver fluke." },
    { name: "Pūhā (sow thistle)", emoji: "🌱", habitats: ["open"],
      north: ALL, south: ALL,
      tip: "Milky sap and soft-edged leaves. Young leaves are the least bitter." },
    { name: "Kawakawa leaves", emoji: "🍃", habitats: ["bush"], southLimit: -44.0,
      north: ALL, south: ALL,
      tip: "Heart-shaped leaves, often hole-y. They make a peppery tea." },
    { name: "Kawakawa fruit", emoji: "🟠", habitats: ["bush"], southLimit: -44.0,
      north: [12, 1, 2, 3], south: [1, 2, 3],
      tip: "Ripe when the upright spikes on female plants turn soft and orange." },
    { name: "Horopito", emoji: "🌶", habitats: ["bush"],
      north: ALL, south: ALL,
      tip: "Red-blotched leaves with a hot, peppery bite. Use a little as a spice." },
    { name: "Wineberry (makomako)", emoji: "🍇", habitats: ["bush", "open"],
      north: [12, 1, 2], south: [1, 2, 3],
      tip: "Small dark-red berries on a small tree with toothed, thin leaves." },
    { name: "Kōnini (tree fuchsia berries)", emoji: "🍇", habitats: ["bush", "water"],
      north: [12, 1, 2, 3], south: [12, 1, 2, 3],
      tip: "Purple-black berries under a tree with peeling orange-brown bark." },
    { name: "Supplejack shoots (kareao)", emoji: "🌿", habitats: ["bush"],
      north: [9, 10, 11, 12], south: [10, 11, 12],
      tip: "Use only the soft tips of new shoots, cooked like asparagus." },
    { name: "Kānuka / mānuka tips", emoji: "🍵", habitats: ["open", "bush"],
      north: ALL, south: ALL,
      tip: "Steep a few fresh leaf tips for a mild tea." },
    { name: "Nasturtium", emoji: "🌺", habitats: ["open", "coast"],
      north: ALL, south: [10, 11, 12, 1, 2, 3, 4, 5],
      tip: "Peppery round leaves and flowers. Common around coastal towns." },
    { name: "Dandelion", emoji: "🌼", habitats: ["open"],
      north: ALL, south: ALL,
      tip: "Young leaves for salad, before the plant flowers hard." },
    { name: "Onion weed (three-cornered garlic)", emoji: "🧄", habitats: ["open", "water"],
      north: [6, 7, 8, 9, 10], south: [7, 8, 9, 10, 11],
      tip: "Triangular stems and a strong garlic smell. No smell means don't eat it: daffodil-family bulbs are poisonous." },
    { name: "Chickweed", emoji: "🌱", habitats: ["open"],
      north: [5, 6, 7, 8, 9, 10], south: [5, 6, 7, 8, 9, 10],
      tip: "Low, soft and sprawling, with a single line of hairs down the stem." },
    { name: "Rose hips (sweet briar)", emoji: "🌹", habitats: ["open"],
      north: [3, 4, 5], south: [3, 4, 5],
      tip: "Scoop out the hairy seeds before using. Great for syrup." },
    { name: "Feral plums", emoji: "🟣", habitats: ["open"],
      north: [12, 1, 2], south: [1, 2, 3],
      tip: "Roadside and riverbank trees. Pick from the tree, not the ground." },
    { name: "Feral apples", emoji: "🍎", habitats: ["open"],
      north: [2, 3, 4, 5], south: [2, 3, 4, 5],
      tip: "Old wilding trees along tracks and riverbeds." },
    { name: "NZ spinach (kōkihi)", emoji: "🥬", habitats: ["coast"], southLimit: -42.5,
      north: [9, 10, 11, 12, 1, 2, 3, 4], south: [10, 11, 12, 1, 2, 3],
      tip: "Fleshy, triangular leaves on sand and gravel shores. Blanch it to remove oxalates." },
    { name: "Karengo (native nori)", emoji: "🌊", habitats: ["coast"],
      north: [6, 7, 8, 9, 10], south: [6, 7, 8, 9, 10],
      tip: "Thin, purplish seaweed on wave-washed rocks. Take it only from clean water, well away from stormwater outlets." },
  ];

  const BERRY = /berr|fruit|kōnini|plum|apple/i;

  /* Coarse region name for the caption. Boxes, not boundaries: it only
   * needs to read right for where people actually start from. */
  function isNorthIsland(lat, lon) {
    return lat > -40.4 || (lon > 174.6 && lat > -41.7);
  }
  function regionName(lat, lon) {
    if (isNorthIsland(lat, lon)) {
      if (lat > -36.4) return "Northland";
      if (lat > -37.3) return "Auckland";
      if (lat > -39.0) return lon > 176.9 ? "the eastern Bay of Plenty" : "Waikato and the Bay of Plenty";
      return lon > 176.0 ? "Hawke's Bay and the east" : "the lower North Island";
    }
    if (lat > -42.0 && lon > 172.3) return "Nelson and Marlborough";
    if ((lat > -42.0 && lon <= 172.3) || (lat > -44.0 && lon < 171.3)) return "the West Coast";
    if (lat > -44.9) return "Canterbury";
    if (lat > -46.0 && lon > 168.5) return "Otago";
    return "Southland";
  }
  function zoneOf(lat, lon) {
    return (isNorthIsland(lat, lon) || (lat > -42.0 && lon > 172.3)) ? "north" : "south";
  }

  /* In-season items near (lat, lon) in month (1-12). Returns
   * { region, month, items, berryWarning } where berryWarning is true when
   * any listed item is a berry/fruit (tutu fruits at the same time). */
  function inSeason(lat, lon, month) {
    const zone = zoneOf(lat, lon);
    const items = ITEMS.filter((it) =>
      it[zone].includes(month) && (it.southLimit == null || lat >= it.southLimit));
    return {
      region: regionName(lat, lon),
      month,
      items,
      berryWarning: items.some((it) => BERRY.test(it.name)),
    };
  }

  const MONTHS = ["January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December"];
  function monthName(m) { return MONTHS[m - 1]; }

  return { inSeason, regionName, monthName, ITEMS };
})();
