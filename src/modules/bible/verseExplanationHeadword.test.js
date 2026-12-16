jest.mock('./service.js', () => ({ addVerseExplanation: jest.fn() }));

import { addVerseExplanation, previewWordStudyHeadword } from './controller.js';
import * as service from './service.js';

it('uses the same completed heading in the admin preview and the saved payload', async () => {
  const row = { surfaceText: 'Praise - yadah', strongsId: 'H3034', customDefinition: 'To give thanks.' };
  const preview = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  previewWordStudyHeadword({ body: row }, preview);
  const surfaceText = preview.json.mock.calls[0][0].returnData.surfaceText;
  expect(surfaceText).toBe('Praise — יָדָה (yadah)');

  const body = { id: 12, sharedStudyVersion: 5, wordStudies: [row] };
  const save = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  service.addVerseExplanation.mockResolvedValueOnce({ status: 200 });
  await addVerseExplanation({ user: { id: 'admin' }, body }, save);
  expect(service.addVerseExplanation).toHaveBeenCalledWith({
    ...body, wordStudies: [{ ...row, surfaceText }],
  }, 'admin');
});
