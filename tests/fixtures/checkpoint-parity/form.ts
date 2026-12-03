import { route } from '../../../src';

export const form = route({ method: 'POST', path: '/form', expose: true }, async (ctx) => {
  const data = ctx.content as FormData;
  const file = data.get('file');
  return {
    isFormData: data instanceof FormData,
    name: data.get('name'),
    fileName: file instanceof File ? file.name : null,
    fileText: file instanceof File ? await file.text() : null,
  };
});
