import { Prisma } from '@prisma/client';

const children = {
  verseWordStudyEntry: ['verse_word_studies_detailed', {
    strongsId: 'strongsId', surfaceText: 'surface_text', customDefinition: 'custom_definition', sortOrder: 'sort_order',
  }],
  versePracticalApplication: ['verse_practical_applications', { applicationText: 'application_text', sortOrder: 'sort_order' }],
  verseCrossReference: ['verse_cross_references', {
    bookName: 'book_name', chapter: 'chapter', verseNumber: 'verse_number', verseEnd: 'verse_end',
    referenceText: 'reference_text', commentary: 'commentary', sortOrder: 'sort_order',
  }],
  verseTheme: ['verse_themes', { themeName: 'theme_name', sortOrder: 'sort_order' }],
};

// PostgreSQL applies the full patch in one trip, retaining omitted columns and
// honoring explicit nulls. Identifiers come only from the static schema map.
export async function updateExplanationChildren(tx, model, explanationId, patch) {
  if (patch.length <= 1) {
    for (const { row, data } of patch) await tx[model].update({ where: { id: row.id }, data });
    return;
  }
  const [table, columns] = children[model];
  const identifier = name => Prisma.raw(`"${name}"`);
  const relation = identifier(table);
  const keys = new Set(patch.flatMap(({ data }) => Object.keys(data)));
  const assignments = [...keys].map(key => {
    const column = identifier(columns[key]);
    return Prisma.sql`${column} = CASE WHEN item.patch ? ${columns[key]} THEN value.${column} ELSE target.${column} END`;
  });
  const rows = patch.map(({ row, data }) => ({
    id: row.id,
    ...Object.fromEntries(Object.entries(data).map(([key, value]) => [columns[key], value])),
  }));
  const json = JSON.stringify(rows, (_, value) => typeof value === 'bigint' ? value.toString() : value);
  const updated = await tx.$executeRaw`
    UPDATE ${relation} AS target
    SET ${Prisma.join(assignments)}
    FROM jsonb_array_elements(${json}::jsonb) AS item(patch)
    CROSS JOIN LATERAL jsonb_populate_record(NULL::${relation}, item.patch) AS value
    WHERE target.id = value.id AND target.explanation_id = ${explanationId}
  `;
  if (updated !== patch.length) {
    throw Object.assign(new Error('An explanation row changed before saving'), { code: 'P2025' });
  }
}
