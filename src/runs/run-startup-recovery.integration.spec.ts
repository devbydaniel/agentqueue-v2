/* eslint-disable sonarjs/publicly-writable-directories */
import {
  getTestDb,
  truncateAll,
  closeTestDb,
} from '../../test/integration/db.js';
import { RunRepository } from './run.repository.js';
import { RunStartupRecoveryService } from './run-startup-recovery.service.js';

describe('RunStartupRecoveryService (integration)', () => {
  let runRepo: RunRepository;
  let recoveryService: RunStartupRecoveryService;

  beforeAll(() => {
    const db = getTestDb();
    runRepo = new RunRepository(db);
    recoveryService = new RunStartupRecoveryService(runRepo);
  });

  beforeEach(async () => {
    await truncateAll();
  });

  afterAll(async () => {
    await closeTestDb();
  });

  it('should mark running run rows as interrupted on init', async () => {
    const runningRun = await runRepo.create({
      source: 'manual',
      cwd: '/tmp/test-repo',
      prompt: 'abandoned run',
    });
    runningRun.status = 'running';
    runningRun.startedAt = new Date();
    runningRun.attemptsMade = 1;
    await runRepo.save(runningRun);

    const waitingRun = await runRepo.create({
      source: 'cron',
      cwd: '/tmp/test-repo',
      prompt: 'waiting run',
    });

    await recoveryService.onModuleInit();

    const recovered = await runRepo.findById(runningRun.id);
    expect(recovered!.status).toBe('interrupted');
    expect(recovered!.errorMessage).toBe(
      'Process restarted while run was in progress',
    );
    expect(recovered!.completedAt).toBeInstanceOf(Date);

    const stillWaiting = await runRepo.findById(waitingRun.id);
    expect(stillWaiting!.status).toBe('waiting');
  });

  it('should not touch already-terminal runs', async () => {
    const succeededRun = await runRepo.create({
      source: 'manual',
      cwd: '/tmp/test-repo',
      prompt: 'completed run',
    });
    succeededRun.status = 'succeeded';
    succeededRun.completedAt = new Date();
    await runRepo.save(succeededRun);

    await recoveryService.onModuleInit();

    const unchanged = await runRepo.findById(succeededRun.id);
    expect(unchanged!.status).toBe('succeeded');
  });

  it('should handle no abandoned runs gracefully', async () => {
    await recoveryService.onModuleInit();
  });
});
