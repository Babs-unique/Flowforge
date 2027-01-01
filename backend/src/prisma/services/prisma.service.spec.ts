import { PrismaService } from './prisma.service.js';

describe('PrismaService shutdown', () => {
  it('disconnects its own database client through Nest lifecycle cleanup', async () => {
    const service = Object.create(PrismaService.prototype) as PrismaService;
    const disconnect = vi
      .spyOn(service, '$disconnect')
      .mockResolvedValue(undefined);

    await service.onApplicationShutdown();

    expect(disconnect).toHaveBeenCalledOnce();
  });
});
