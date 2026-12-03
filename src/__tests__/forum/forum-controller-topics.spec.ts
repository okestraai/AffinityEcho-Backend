import { ForbiddenException } from '@nestjs/common';
import { ForumController } from '../../modules/forum/controllers/forum.controller';

describe('ForumController.getForum topics', () => {
  const build = (forumFor = jest.fn().mockResolvedValue({})) => {
    const forumService = {
      findForumById: jest
        .fn()
        .mockResolvedValue({ id: 'f1', name: 'D&I', topicCount: 2 }),
    };
    const topicService = {
      findAllTopics: jest.fn().mockResolvedValue({
        data: [{ id: 't1' }, { id: 't2' }],
        pagination: { total: 2 },
      }),
    };
    const controller = new ForumController(
      forumService as any,
      topicService as any,
      {} as any,
      { forumFor } as any,
    );
    return { controller, forumService, topicService };
  };

  it("returns the forum's topics, listed for this viewer", async () => {
    const { controller, topicService } = build();
    const result = await controller.getForum('f1', { userId: 'u1' });

    expect(result.forum_topics.map((t: any) => t.id)).toEqual(['t1', 't2']);
    expect(topicService.findAllTopics).toHaveBeenCalledWith(
      expect.objectContaining({ forumId: 'f1', sortBy: 'recent' }),
      'u1',
    );
  });

  it('shows nothing when the viewer may not see the forum', async () => {
    const { controller, topicService } = build(
      jest.fn().mockRejectedValue(new ForbiddenException()),
    );
    await expect(
      controller.getForum('f1', { userId: 'u1' }),
    ).rejects.toThrow(ForbiddenException);
    expect(topicService.findAllTopics).not.toHaveBeenCalled();
  });
});
