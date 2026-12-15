const sponsorBrain = require('./sponsor-brain');
const graph = require('./industry-patterns.json');
const { ARCHETYPES } = require('../../js/archetypes-v2.js');
const { LEXICON } = require('../../type/js/lexicon.js');

const INDUSTRIES = new Map((graph.industries || []).map((item) => [item.industry, item]));
const ENTRIES = new Map(LEXICON.map((item) => [item.id, item]));
const BUILT = new Map(
  ARCHETYPES.filter((item) => item.built !== false).map((item) => [item.id, item])
);
const COMMON_VALUES = [
  'wisdom',
  'craft',
  'protection',
  'innovation',
  'beauty',
  'justice',
  'healing',
  'harmony',
  'courage',
  'prosperity',
  'transformation',
  'community',
  'creation',
  'victory',
  'love',
  'knowledge',
  'order',
  'freedom',
  'truth',
  'strength',
];
const BRIEF_STOPWORDS = new Set([
  'about',
  'after',
  'along',
  'because',
  'before',
  'being',
  'brand',
  'business',
  'customers',
  'every',
  'from',
  'have',
  'into',
  'made',
  'make',
  'more',
  'most',
  'people',
  'should',
  'that',
  'their',
  'them',
  'they',
  'this',
  'through',
  'under',
  'what',
  'when',
  'where',
  'which',
  'while',
  'with',
  'your',
]);
const vocabularyCache = new Map();

function unique(items) {
  return [...new Set(items.filter(Boolean))];
}

function normalize(value) {
  return sponsorBrain.normalize(value);
}

function displayTerm(value) {
  const text = String(value || '').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : '';
}

function templeReferences(group, limit = 4) {
  return (group?.members || [])
    .filter((item) => BUILT.has(item.id))
    .sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((item) => ({ id: item.id, name: item.unicode, weight: item.weight, why: item.why }));
}

function aliasRecords() {
  if (!vocabularyCache.has('aliases')) {
    const records = [];
    for (const [term, targets] of Object.entries(graph.aliases || {})) {
      for (const target of targets) {
        const industry = INDUSTRIES.get(target.industry);
        if (!industry) continue;
        records.push({
          term,
          weight: Number(target.weight) || 1,
          industry: target.industry,
          group: industry,
          normalized: normalize(term),
        });
      }
    }
    vocabularyCache.set('aliases', records);
  }
  return vocabularyCache.get('aliases');
}

function aliasesForIndustry(industryId) {
  return aliasRecords()
    .filter((item) => item.industry === industryId)
    .sort((a, b) => b.weight - a.weight || a.term.localeCompare(b.term))
    .map((item) => item.term)
    .slice(0, 6);
}

function tradeVocabulary() {
  if (vocabularyCache.has('trade')) return vocabularyCache.get('trade');
  const items = [];
  for (const group of INDUSTRIES.values()) {
    const terms = aliasesForIndustry(group.industry);
    const base = {
      kind: 'trade',
      industry: group.industry,
      industryName: group.name,
      sector: group.sector,
      description: group.tagline,
      temples: templeReferences(group),
      terms,
    };
    items.push({
      ...base,
      id: `trade:${group.industry}`,
      label: group.name,
      value: group.name,
      canonical: true,
      rank: 3,
    });
    for (const alias of aliasRecords().filter((item) => item.industry === group.industry)) {
      items.push({
        ...base,
        id: `trade:${group.industry}:${alias.normalized}`,
        label: displayTerm(alias.term),
        value: alias.term,
        canonical: false,
        rank: alias.weight,
      });
    }
  }
  vocabularyCache.set('trade', items);
  return items;
}

function offeringVocabulary() {
  if (vocabularyCache.has('offering')) return vocabularyCache.get('offering');
  const items = aliasRecords().map((alias) => ({
    id: `offering:${alias.industry}:${alias.normalized}`,
    kind: 'offering',
    label: displayTerm(alias.term),
    value: alias.term,
    industry: alias.industry,
    industryName: alias.group.name,
    sector: alias.group.sector,
    description: alias.group.tagline,
    temples: templeReferences(alias.group),
    terms: [alias.term],
    canonical: false,
    rank: alias.weight,
  }));
  vocabularyCache.set('offering', items);
  return items;
}

function valueVocabulary() {
  if (vocabularyCache.has('value')) return vocabularyCache.get('value');
  const values = new Map();
  function add(raw, entry) {
    const label = String(raw || '').trim();
    const normalized = normalize(label);
    if (!normalized || normalized.length < 3 || label.length > 42) return;
    if (!values.has(normalized)) {
      values.set(normalized, {
        id: `value:${normalized.replace(/\s/g, '-')}`,
        kind: 'value',
        label: displayTerm(label),
        value: label.toLowerCase(),
        description: '',
        temples: [],
        terms: [label.toLowerCase()],
        canonical: false,
        rank: COMMON_VALUES.includes(normalized) ? 4 : 1,
      });
    }
    const item = values.get(normalized);
    if (entry && BUILT.has(entry.id) && !item.temples.some((temple) => temple.id === entry.id)) {
      item.temples.push({ id: entry.id, name: entry.unicode, weight: 1 });
    }
  }
  for (const common of COMMON_VALUES) add(common, null);
  for (const entry of LEXICON) {
    for (const domain of String(entry.domain || '').split(',')) add(domain, entry);
  }
  for (const item of values.values()) {
    item.temples = item.temples.slice(0, 4);
    item.description = item.temples.length
      ? `Resonates with ${item.temples
          .slice(0, 3)
          .map((temple) => temple.name)
          .join(', ')}.`
      : 'Add this as a custom value and the engine will trace it through names, domains, and lore.';
  }
  const items = [...values.values()];
  vocabularyCache.set('value', items);
  return items;
}

function phraseIncludes(text, phrase) {
  const haystack = ` ${normalize(text)} `;
  const needle = normalize(phrase);
  return needle.length >= 3 && haystack.includes(` ${needle} `);
}

function suggestionScore(item, query) {
  if (!query) return item.rank * 10 + (item.canonical ? 8 : 0);
  const label = normalize(item.label);
  const terms = unique([label, ...(item.terms || []).map(normalize)]);
  let score = 0;
  for (const term of terms) {
    if (!term) continue;
    if (term === query) score = Math.max(score, 220);
    else if (term.startsWith(query)) score = Math.max(score, 160);
    else if (phraseIncludes(term, query)) score = Math.max(score, 125);
    else if (term.includes(query)) score = Math.max(score, 90);
    else if (query.length >= 6 && query.length > term.length + 2 && phraseIncludes(query, term)) {
      score = Math.max(score, 65);
    }
  }
  return score + (score ? item.rank : 0);
}

function suggest(kind, query, limit = 8) {
  const vocabulary =
    kind === 'trade'
      ? tradeVocabulary()
      : kind === 'offering'
        ? offeringVocabulary()
        : valueVocabulary();
  const normalized = normalize(query).slice(0, 80);
  return vocabulary
    .map((item) => ({ item, score: suggestionScore(item, normalized) }))
    .filter((entry) => entry.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.item.temples.length - a.item.temples.length ||
        a.item.label.localeCompare(b.item.label)
    )
    .slice(0, limit)
    .map(({ item, score }) => ({ ...item, suggestionScore: score }));
}

function resolveIndustries(trade, offerings) {
  const matches = new Map();
  function add(industryId, score, matchedBy) {
    if (!INDUSTRIES.has(industryId)) return;
    const current = matches.get(industryId);
    if (!current || current.score < score) {
      matches.set(industryId, {
        ...INDUSTRIES.get(industryId),
        score,
        matchedBy: unique([...(current?.matchedBy || []), matchedBy]).slice(0, 4),
      });
    } else if (matchedBy && !current.matchedBy.includes(matchedBy)) {
      current.matchedBy = unique([...current.matchedBy, matchedBy]).slice(0, 4);
    }
  }
  const tradeNorm = normalize(trade);
  if (tradeNorm) {
    for (const group of INDUSTRIES.values()) {
      if (tradeNorm === normalize(group.industry) || tradeNorm === normalize(group.name)) {
        add(group.industry, 100, trade);
      } else if (
        tradeNorm.length >= 5 &&
        (phraseIncludes(group.name, tradeNorm) || phraseIncludes(tradeNorm, group.name))
      ) {
        add(group.industry, 75, trade);
      }
    }
  }
  const sources = unique([trade, ...offerings]);
  for (const source of sources) {
    const sourceNorm = normalize(source);
    if (!sourceNorm) continue;
    const candidates = [];
    for (const alias of aliasRecords()) {
      if (alias.normalized === sourceNorm) {
        candidates.push({ alias, score: 80 + alias.weight * 5 });
      } else if (
        alias.normalized.length >= 5 &&
        (phraseIncludes(sourceNorm, alias.normalized) ||
          phraseIncludes(alias.normalized, sourceNorm))
      ) {
        candidates.push({ alias, score: 45 + alias.weight * 5 });
      }
    }
    candidates
      .sort((a, b) => b.score - a.score || b.alias.normalized.length - a.alias.normalized.length)
      .slice(0, 4)
      .forEach(({ alias, score }) => add(alias.industry, score, source));
  }
  return [...matches.values()]
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, 8);
}

function cleanList(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(',');
  return unique(source.map((item) => String(item || '').trim()).filter(Boolean));
}

function businessProfile(input = {}) {
  const offerings = cleanList(input.offerings);
  const values = cleanList(input.values);
  const keywords = cleanList(input.keywords);
  const briefWords = normalize(input.brief)
    .split(' ')
    .filter((word) => word.length > 4 && !BRIEF_STOPWORDS.has(word));
  const industries = resolveIndustries(input.industry, offerings);
  return {
    industries,
    offerings,
    values,
    keywords: unique([...keywords, ...offerings, ...values, ...briefWords]).slice(0, 24),
  };
}

function domainReason(entry, hits) {
  return {
    type: 'domain',
    lead: 'Your values live in the temple’s domain.',
    why: `${entry.unicode} holds ${entry.domain}. Your selected ${hits
      .map((hit) => `“${hit}”`)
      .join(', ')} aligns directly with that canonical sphere of influence.`,
  };
}

function sharedPatternSeats(templeId, relatedTo) {
  if (!relatedTo || templeId === relatedTo) return [];
  const related = new Map((graph.byEntry[relatedTo] || []).map((seat) => [seat.industry, seat]));
  return (graph.byEntry[templeId] || [])
    .filter((seat) => related.has(seat.industry))
    .map((seat) => ({
      industry: seat.industry,
      name: seat.name,
      weight: Math.max(seat.weight, related.get(seat.industry).weight),
    }))
    .sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name));
}

function fitScore(score) {
  return Math.max(1, Math.min(99, Math.round(100 * (1 - Math.exp(-score / 70)))));
}

function matchLabel(score) {
  if (score >= 90) return 'Exceptional resonance';
  if (score >= 75) return 'Strong resonance';
  if (score >= 55) return 'Clear resonance';
  return 'Exploratory resonance';
}

function rankTemples(input = {}, limit = 2000) {
  const profile = businessProfile(input);
  const primary = profile.industries[0];
  const relatedTo = BUILT.has(input.relatedTo) ? input.relatedTo : null;
  const matches = sponsorBrain.matchTemplesForBusiness(
    {
      businessName: input.businessName,
      domain: input.domain || input.websiteUrl,
      industry: primary?.name || input.industry,
      industrySeat: input.industrySeat,
      keywords: profile.keywords,
    },
    2000
  );
  const items = matches.map((match) => {
    const entry = ENTRIES.get(match.slug) || {};
    const seats = graph.byEntry[match.slug] || [];
    const seatHits = profile.industries
      .map((industry) => {
        const seat = seats.find((item) => item.industry === industry.industry);
        return seat
          ? { ...seat, matchedBy: industry.matchedBy, primary: industry === primary }
          : null;
      })
      .filter(Boolean);
    const domainHits = profile.values.filter((value) => phraseIncludes(entry.domain, value));
    const sharedPatterns = sharedPatternSeats(match.slug, relatedTo);
    let score = match.score;
    for (const seat of seatHits) {
      score += seat.primary ? (seat.weight === 2 ? 18 : 6) : seat.weight === 2 ? 30 : 16;
    }
    score += Math.min(30, domainHits.length * 10);
    if (relatedTo) {
      score += Math.min(40, sharedPatterns.length * 12);
      if (match.slug === relatedTo) score += 20;
      else if (entry.pantheon === ENTRIES.get(relatedTo)?.pantheon) score += 6;
    }
    const industryReasons = seatHits.slice(0, 3).map((seat) => ({
      type: 'industry',
      lead: seat.weight === 2 ? 'A primary industry seat.' : 'A resonant industry seat.',
      why: `${seat.name}: ${seat.why}`,
    }));
    const reasons = [
      ...industryReasons,
      ...match.reasons.filter((reason) => reason.type !== 'industry'),
      ...(domainHits.length ? [domainReason(entry, domainHits)] : []),
    ];
    if (!reasons.length && match.composed) reasons.push(match.composed);
    const signals = [
      ...(match.axes.namesake
        ? [
            {
              id: 'namesake',
              label: 'Namesake alignment',
              detail: 'The brand name points directly to this restored name.',
            },
          ]
        : []),
      ...seatHits.map((seat) => ({
        id: `industry:${seat.industry}`,
        label: seat.weight === 2 ? 'Primary industry seat' : 'Resonant industry seat',
        detail: seat.name,
        why: seat.why,
      })),
      ...(domainHits.length
        ? [{ id: 'values', label: 'Canonical value alignment', detail: domainHits.join(' · ') }]
        : []),
      ...sharedPatterns.slice(0, 3).map((seat) => ({
        id: `shared:${seat.industry}`,
        label: 'Shared pattern energy',
        detail: seat.name,
      })),
    ];
    return {
      ...match,
      score,
      baseScore: match.score,
      fitScore: fitScore(score),
      matchLabel: matchLabel(fitScore(score)),
      reasons: reasons.slice(0, 4),
      signals,
      matchedTerms: domainHits,
      sharedPatterns,
      patternSeats: [...seats]
        .sort((a, b) => b.weight - a.weight || a.name.localeCompare(b.name))
        .slice(0, 6)
        .map((seat) => ({ industry: seat.industry, name: seat.name, weight: seat.weight })),
      relatedTo,
    };
  });
  items.sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug));
  return {
    items: items.slice(0, limit),
    profile: {
      industries: profile.industries.slice(0, 4).map((item) => ({
        id: item.industry,
        name: item.name,
        sector: item.sector,
        matchedBy: item.matchedBy,
      })),
      offerings: profile.offerings,
      values: profile.values,
      interpretedTerms: profile.keywords,
    },
    engine: {
      model: 'canonical-resonance-v2',
      flagshipCount: BUILT.size,
      industryCount: Number(graph.meta?.industryCount || INDUSTRIES.size),
      aliasCount: Number(graph.meta?.aliasCount || aliasRecords().length),
      scoreLabel: 'Evidence index, not a performance forecast',
    },
  };
}

module.exports = {
  businessProfile,
  rankTemples,
  resolveIndustries,
  suggest,
};
