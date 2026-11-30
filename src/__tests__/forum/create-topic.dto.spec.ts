import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateTopicDto } from '../../modules/forum/dto/create-topic.dto';

const errorsFor = async (body: Record<string, unknown>) =>
  validate(plainToInstance(CreateTopicDto, body));

describe('CreateTopicDto', () => {
  it('accepts a title with an empty body, as the app sends', async () => {
    expect(await errorsFor({ title: 'A real question', content: '' })).toHaveLength(0);
  });

  it.each(['', '   '])('refuses a blank title (%j)', async (title) => {
    const errors = await errorsFor({ title, content: 'body' });
    expect(errors.map((e) => e.property)).toContain('title');
  });

  it('refuses a title over 200 characters and a body over 5000', async () => {
    const errors = await errorsFor({ title: 'x'.repeat(201), content: 'y'.repeat(5001) });
    expect(errors.map((e) => e.property).sort()).toEqual(['content', 'title']);
  });
});
