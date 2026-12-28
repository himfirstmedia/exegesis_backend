-- Only populate newly inserted plans. Never replace published assignments or progress.
WITH new_plans AS (
  INSERT INTO "reading_plans" ("planId", "title", "description", "total_days", "created_on")
  VALUES
    ('JOHN-21', 'The Gospel of John', 'Read one chapter each day, from the Word made flesh to the risen Jesus.', 21, NOW()),
    ('BIBLE-365', 'The whole Bible', 'Read from Genesis to Revelation in a year, three or four chapters at a time.', 365, NOW()),
    ('NT-90', 'The New Testament', 'Follow the life of Jesus, the early church and the letters in 90 readings.', 90, NOW())
  ON CONFLICT ("planId") DO NOTHING
  RETURNING "planId", "total_days"
), canon AS (
  SELECT book, ordinal, chapter
  FROM unnest(
    ARRAY['Genesis','Exodus','Leviticus','Numbers','Deuteronomy','Joshua','Judges','Ruth','1 Samuel','2 Samuel',
      '1 Kings','2 Kings','1 Chronicles','2 Chronicles','Ezra','Nehemiah','Esther','Job','Psalms','Proverbs',
      'Ecclesiastes','Song of Solomon','Isaiah','Jeremiah','Lamentations','Ezekiel','Daniel','Hosea','Joel','Amos',
      'Obadiah','Jonah','Micah','Nahum','Habakkuk','Zephaniah','Haggai','Zechariah','Malachi','Matthew','Mark',
      'Luke','John','Acts','Romans','1 Corinthians','2 Corinthians','Galatians','Ephesians','Philippians','Colossians',
      '1 Thessalonians','2 Thessalonians','1 Timothy','2 Timothy','Titus','Philemon','Hebrews','James','1 Peter',
      '2 Peter','1 John','2 John','3 John','Jude','Revelation'],
    ARRAY[50,40,27,36,34,24,21,4,31,24,22,25,29,36,10,13,10,42,150,31,12,8,66,52,5,48,12,14,3,9,1,4,7,3,3,3,2,14,4,
      28,16,24,21,28,16,16,13,6,6,4,4,5,3,6,4,3,1,13,5,5,3,5,1,1,1,22]
  ) WITH ORDINALITY AS books(book, chapters, ordinal)
  CROSS JOIN LATERAL generate_series(1, chapters) AS ch(chapter)
), readings AS (
  SELECT "planId", book, ordinal, chapter,
    ntile(total_days) OVER (PARTITION BY "planId" ORDER BY ordinal, chapter) AS day
  FROM new_plans JOIN canon ON "planId" = 'BIBLE-365'
    OR ("planId" = 'JOHN-21' AND book = 'John')
    OR ("planId" = 'NT-90' AND ordinal >= 40)
)
INSERT INTO daily_assignments (plan_id, day_number, title, chapters_json, created_on)
SELECT "planId", day, string_agg(book || ' ' || chapter, ', ' ORDER BY ordinal, chapter),
  json_agg(json_build_object('book', book, 'chapter', chapter) ORDER BY ordinal, chapter)::text, NOW()
FROM readings GROUP BY "planId", day;
