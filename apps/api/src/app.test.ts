import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import type { WorkspaceMemberSummary } from '@teamflow/contracts/workspaces';
import type { WorkspaceTask } from '@teamflow/contracts/tasks';

import { InMemoryTaskRepository } from './modules/tasks/in-memory-task.repository.ts';
import { FakePasswordHasher } from './modules/auth/fake-password-hasher.ts';
import { InMemoryUserRepository } from './modules/users/in-memory-user.repository.ts';
import { createApp } from './app.ts';
import { FakeSessionTokenManager } from './modules/auth/fake-session-token-manager.ts';
import { InMemorySessionRepository } from './modules/sessions/in-memory-session.repository.ts';
import { InMemoryWorkspaceRepository } from './modules/workspaces/in-memory-workspace.repository.ts';
import type { WorkspaceRepository } from './modules/workspaces/workspace.repository.ts';
import type {
  WorkspaceTaskPage,
  WorkspaceTaskRepository,
} from './modules/workspace-tasks/workspace-task.repository.ts';

const TEST_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
] as const;

const TEST_ORIGIN = TEST_ORIGINS[0];

function createTestApp(
  workspaceRepository?: WorkspaceRepository,
  userRepository = new InMemoryUserRepository(),
  workspaceTaskRepository: WorkspaceTaskRepository = {
    async listForMember() {
      return null;
    },
    async createForMember() {
      return null;
    },
    async updateForUser() {
      return null;
    },
    async deleteForUser() {
      return false;
    },
  }
) {
  return createApp({
    taskRepository: new InMemoryTaskRepository(),
    workspaceRepository:
      workspaceRepository ?? new InMemoryWorkspaceRepository(userRepository),
    workspaceTaskRepository,
    userRepository,
    sessionRepository: new InMemorySessionRepository(),
    passwordHasher: new FakePasswordHasher(),
    sessionTokenManager: new FakeSessionTokenManager(),
    secureSessionCookie: false,
    trustedOrigins: TEST_ORIGINS,
  });
}

function browserRequest(
  app: ReturnType<typeof createApp>,
  origin: string = TEST_ORIGIN
) {
  return request.agent(app).set('Origin', origin);
}

async function authenticatedBrowserRequest(
  app: ReturnType<typeof createApp>,
  origin: string = TEST_ORIGIN,
  email: string = 'task-owner@example.com'
) {
  const agent = browserRequest(app, origin);

  const registrationInput = {
    email,
    displayName: 'Task Owner',
    password: 'Strong test password 123!',
  };

  await agent.post('/api/auth/register').send(registrationInput).expect(201);

  await agent
    .post('/api/auth/login')
    .send({
      email: registrationInput.email,
      password: registrationInput.password,
    })
    .expect(200);

  return agent;
}

async function createWorkspaceMembershipFixture() {
  const userRepository = new InMemoryUserRepository();
  const repository = new InMemoryWorkspaceRepository(userRepository);
  const app = createTestApp(repository, userRepository);

  const owner = await authenticatedBrowserRequest(
    app,
    TEST_ORIGIN,
    'role-owner@example.com'
  );

  const member = await authenticatedBrowserRequest(
    app,
    TEST_ORIGIN,
    'role-member@example.com'
  );

  const created = await owner
    .post('/api/workspaces')
    .send({ name: 'Role Management Team' })
    .expect(201);

  const workspaceId: string = created.body.data.id;

  const added = await owner
    .post(`/api/workspaces/${workspaceId}/members`)
    .send({ email: 'role-member@example.com' })
    .expect(201);

  const membership: WorkspaceMemberSummary = added.body.data;

  return {
    app,
    repository,
    owner,
    member,
    workspaceId,
    membership,
  };
}

describe('task API authentication', () => {
  const taskPath = '/api/tasks/00000000-0000-4000-8000-000000000000';

  it.each([
    { method: 'get', path: '/api/tasks' },
    { method: 'post', path: '/api/tasks' },
    { method: 'get', path: taskPath },
    { method: 'patch', path: taskPath },
    { method: 'delete', path: taskPath },
  ] as const)('rejects anonymous $method $path', async ({ method, path }) => {
    const app = createTestApp();

    // Trusted origin, but no authenticated session.
    const response = await browserRequest(app)[method](path);

    expect(response.status).toBe(401);
    expect(response.body).toEqual({
      error: {
        code: 'UNAUTHENTICATED',
        message: 'Authentication required',
      },
    });
  });
});

describe('task API', () => {
  it('creates a task and returns it from the list endpoint', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const createResponse = await agent.post('/api/tasks').send({
      title: 'Design task module',
      description: 'Learn backend boundaries',
    });

    expect(createResponse.status).toBe(201);
    expect(createResponse.body.data).toMatchObject({
      title: 'Design task module',
      description: 'Learn backend boundaries',
      status: 'todo',
    });

    expect(createResponse.body.data.id).toEqual(expect.any(String));

    const listResponse = await agent.get('/api/tasks');

    expect(listResponse.status).toBe(200);
    expect(listResponse.body.data).toEqual([createResponse.body.data]);

    const meResponse = await agent.get('/api/auth/me').expect(200);

    expect(createResponse.body.data.ownerId).toBe(meResponse.body.data.id);
  });

  it('rejects an invalid task payload', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.post('/api/tasks').send({
      title: '',
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: [
          {
            path: 'title',
          },
        ],
      },
    });
  });

  it('returns a stable error for an unknown route', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.get('/api/unknown');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route not found',
      },
    });
  });

  it('partially updates a task and preserves omitted fields', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const createResponse = await agent.post('/api/tasks').send({
      title: 'Original title',
      description: 'Original description',
    });

    const response = await agent
      .patch(`/api/tasks/${createResponse.body.data.id}`)
      .send({
        description: null,
        status: 'in_progress',
      });

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      id: createResponse.body.data.id,
      title: 'Original title',
      description: null,
      status: 'in_progress',
    });
  });

  it('rejects an empty task update', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const createResponse = await agent.post('/api/tasks').send({
      title: 'Unchanged task',
    });

    const response = await agent
      .patch(`/api/tasks/${createResponse.body.data.id}`)
      .send({});

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
      },
    });
  });

  it('rejects an invalid task status', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const createResponse = await agent.post('/api/tasks').send({
      title: 'Status validation',
    });

    const response = await agent
      .patch(`/api/tasks/${createResponse.body.data.id}`)
      .send({
        status: 'finished',
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
      },
    });
  });

  it('returns not found when updating a missing task', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent
      .patch('/api/tasks/00000000-0000-4000-8000-000000000000')
      .send({
        title: 'Updated title',
      });

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: {
        code: 'TASK_NOT_FOUND',
        message: 'Task not found',
      },
    });
  });

  it('returns a task by ID', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const createResponse = await agent.post('/api/tasks').send({
      title: 'Implement task lookup',
    });

    const response = await agent.get(
      `/api/tasks/${createResponse.body.data.id}`
    );

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual(createResponse.body.data);
  });

  it('returns a typed error when a task does not exist', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.get(
      '/api/tasks/00000000-0000-4000-8000-000000000000'
    );

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: {
        code: 'TASK_NOT_FOUND',
        message: 'Task not found',
      },
    });
  });

  it('rejects a malformed task ID', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.get('/api/tasks/not-a-uuid');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        details: [
          {
            path: 'taskId',
          },
        ],
      },
    });
  });

  it('filters tasks by status', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    await agent.post('/api/tasks').send({
      title: 'Todo task',
    });

    const createResponse = await agent.post('/api/tasks').send({
      title: 'Active task',
    });

    await agent.patch(`/api/tasks/${createResponse.body.data.id}`).send({
      status: 'in_progress',
    });

    const response = await agent.get('/api/tasks?status=in_progress');

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0]).toMatchObject({
      title: 'Active task',
      status: 'in_progress',
    });
  });

  it('searches task titles and descriptions', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    await agent.post('/api/tasks').send({
      title: 'Design database schema',
    });

    await agent.post('/api/tasks').send({
      title: 'Build dashboard',
      description: 'Connect the React application',
    });

    const response = await agent.get('/api/tasks?search=DATABASE');

    expect(response.status).toBe(200);
    expect(response.body.data).toHaveLength(1);
    expect(response.body.data[0].title).toBe('Design database schema');
  });

  it('returns a paginated task collection', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    for (const title of ['Task one', 'Task two', 'Task three']) {
      await agent.post('/api/tasks').send({ title });
    }

    const firstPage = await agent.get('/api/tasks?page=1&pageSize=2');

    expect(firstPage.status).toBe(200);
    expect(firstPage.body.data).toHaveLength(2);
    expect(firstPage.body.meta).toEqual({
      page: 1,
      pageSize: 2,
      total: 3,
      totalPages: 2,
    });

    const secondPage = await agent.get('/api/tasks?page=2&pageSize=2');

    expect(secondPage.status).toBe(200);
    expect(secondPage.body.data).toHaveLength(1);
    expect(secondPage.body.meta).toEqual({
      page: 2,
      pageSize: 2,
      total: 3,
      totalPages: 2,
    });
  });

  it('rejects invalid pagination parameters', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.get('/api/tasks?page=0');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        details: [
          {
            path: 'page',
          },
        ],
      },
    });
  });

  it('deletes an existing task', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const createResponse = await agent.post('/api/tasks').send({
      title: 'Delete this task',
    });

    const taskId = createResponse.body.data.id;

    const deleteResponse = await agent.delete(`/api/tasks/${taskId}`);

    expect(deleteResponse.status).toBe(204);
    expect(deleteResponse.text).toBe('');

    const lookupResponse = await agent.get(`/api/tasks/${taskId}`);

    expect(lookupResponse.status).toBe(404);
    expect(lookupResponse.body).toEqual({
      error: {
        code: 'TASK_NOT_FOUND',
        message: 'Task not found',
      },
    });
  });

  it('returns not found when deleting a missing task', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.delete(
      '/api/tasks/00000000-0000-4000-8000-000000000000'
    );

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: {
        code: 'TASK_NOT_FOUND',
        message: 'Task not found',
      },
    });
  });

  it('rejects a malformed task ID when deleting', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.delete('/api/tasks/not-a-uuid');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        details: [
          {
            path: 'taskId',
          },
        ],
      },
    });
  });

  it('lists only the authenticated user’s tasks and totals', async () => {
    const app = createTestApp();

    const alice = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'alice@example.com'
    );

    const bob = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'bob@example.com'
    );

    const aliceTask = await alice
      .post('/api/tasks')
      .send({ title: 'Shared Alice task' })
      .expect(201);

    const bobTask = await bob
      .post('/api/tasks')
      .send({ title: 'Shared Bob task' })
      .expect(201);

    const path = '/api/tasks?search=Shared&status=todo&page=1&pageSize=1';

    const aliceList = await alice.get(path).expect(200);
    const bobList = await bob.get(path).expect(200);

    expect(aliceList.body.data).toEqual([aliceTask.body.data]);
    expect(bobList.body.data).toEqual([bobTask.body.data]);

    const expectedMeta = {
      page: 1,
      pageSize: 1,
      total: 1,
      totalPages: 1,
    };

    expect(aliceList.body.meta).toEqual(expectedMeta);
    expect(bobList.body.meta).toEqual(expectedMeta);
  });

  it('returns a task only to its owner', async () => {
    const app = createTestApp();

    const alice = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'alice@example.com'
    );

    const bob = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'bob@example.com'
    );

    const created = await alice
      .post('/api/tasks')
      .send({ title: 'Alice private task' })
      .expect(201);

    const path = `/api/tasks/${created.body.data.id}`;

    const ownerResponse = await alice.get(path).expect(200);

    expect(ownerResponse.body.data).toEqual(created.body.data);

    const otherUserResponse = await bob.get(path).expect(404);

    expect(otherUserResponse.body).toEqual({
      error: {
        code: 'TASK_NOT_FOUND',
        message: 'Task not found',
      },
    });
  });

  it('allows updates only by the task owner', async () => {
    const app = createTestApp();

    const alice = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'alice@example.com'
    );

    const bob = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'bob@example.com'
    );

    const created = await alice
      .post('/api/tasks')
      .send({
        title: 'Alice private task',
        description: 'Original description',
      })
      .expect(201);

    const path = `/api/tasks/${created.body.data.id}`;

    const denied = await bob
      .patch(path)
      .send({
        title: 'Unauthorized change',
        status: 'done',
      })
      .expect(404);

    expect(denied.body).toEqual({
      error: {
        code: 'TASK_NOT_FOUND',
        message: 'Task not found',
      },
    });

    const unchanged = await alice.get(path).expect(200);

    expect(unchanged.body.data).toEqual(created.body.data);

    const updated = await alice
      .patch(path)
      .send({ status: 'in_progress' })
      .expect(200);

    expect(updated.body.data).toMatchObject({
      id: created.body.data.id,
      ownerId: created.body.data.ownerId,
      title: 'Alice private task',
      description: 'Original description',
      status: 'in_progress',
    });
  });

  it('allows deletion only by the task owner', async () => {
    const app = createTestApp();

    const alice = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'alice@example.com'
    );

    const bob = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'bob@example.com'
    );

    const created = await alice
      .post('/api/tasks')
      .send({ title: 'Alice private task' })
      .expect(201);

    const path = `/api/tasks/${created.body.data.id}`;

    const denied = await bob.delete(path).expect(404);

    expect(denied.body).toEqual({
      error: {
        code: 'TASK_NOT_FOUND',
        message: 'Task not found',
      },
    });

    const unchanged = await alice.get(path).expect(200);

    expect(unchanged.body.data).toEqual(created.body.data);

    const deleted = await alice.delete(path).expect(204);

    expect(deleted.text).toBe('');

    await alice.get(path).expect(404);
  });
});

describe('auth API', () => {
  const registrationInput = {
    email: 'alice@example.com',
    displayName: 'Alice Nguyen',
    password: 'correct horse battery staple',
  };

  it('registers a normalized public user', async () => {
    const app = createTestApp();

    const response = await browserRequest(app)
      .post('/api/auth/register')
      .send({
        ...registrationInput,
        email: '  ALICE@Example.COM  ',
        displayName: '  Alice Nguyen  ',
      });

    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({
      email: 'alice@example.com',
      displayName: 'Alice Nguyen',
    });
    expect(response.body.data.id).toEqual(expect.any(String));
    expect(response.body.data.createdAt).toEqual(expect.any(String));
    expect(response.body.data.updatedAt).toEqual(expect.any(String));
    expect(response.body.data).not.toHaveProperty('passwordHash');
  });

  it('rejects invalid registration input', async () => {
    const app = createTestApp();

    const response = await browserRequest(app)
      .post('/api/auth/register')
      .send({
        ...registrationInput,
        password: 'too short',
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request validation failed',
        details: [
          {
            path: 'password',
          },
        ],
      },
    });
  });

  it('rejects a duplicate email', async () => {
    const app = createTestApp();

    const firstResponse = await browserRequest(app)
      .post('/api/auth/register')
      .send(registrationInput);

    expect(firstResponse.status).toBe(201);

    const duplicateResponse = await browserRequest(app)
      .post('/api/auth/register')
      .send({
        ...registrationInput,
        email: 'ALICE@example.com',
      });

    expect(duplicateResponse.status).toBe(409);
    expect(duplicateResponse.body).toEqual({
      error: {
        code: 'EMAIL_ALREADY_REGISTERED',
        message: 'An account with this email already exists',
      },
    });
  });

  it('logs in and sets an HTTP-only session cookie', async () => {
    const app = createTestApp();

    await browserRequest(app)
      .post('/api/auth/register')
      .send(registrationInput);

    const response = await browserRequest(app).post('/api/auth/login').send({
      email: '  ALICE@Example.COM  ',
      password: registrationInput.password,
    });

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      email: 'alice@example.com',
      displayName: registrationInput.displayName,
    });
    expect(response.body.data).not.toHaveProperty('passwordHash');
    expect(response.body).not.toHaveProperty('session');

    const sessionCookies = response.headers['set-cookie'];

    expect(sessionCookies).toHaveLength(1);
    expect(sessionCookies?.[0]).toContain(
      'teamflow_session=test-session-token-1'
    );
    expect(sessionCookies?.[0]).toContain('HttpOnly');
    expect(sessionCookies?.[0]).toContain('SameSite=Lax');
    expect(sessionCookies?.[0]).toContain('Path=/');
    expect(sessionCookies?.[0]).toContain('Expires=');
    expect(sessionCookies?.[0]).not.toContain('Secure');
  });

  it('rejects invalid credentials without setting a cookie', async () => {
    const app = createTestApp();

    await browserRequest(app)
      .post('/api/auth/register')
      .send(registrationInput);

    const response = await browserRequest(app).post('/api/auth/login').send({
      email: registrationInput.email,
      password: 'incorrect password',
    });

    expect(response.status).toBe(401);
    expect(response.body).toEqual({
      error: {
        code: 'INVALID_CREDENTIALS',
        message: 'Email or password is incorrect',
      },
    });
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('returns the authenticated user from the session cookie', async () => {
    const app = createTestApp();
    const agent = browserRequest(app);

    await agent.post('/api/auth/register').send(registrationInput);

    const loginResponse = await agent.post('/api/auth/login').send({
      email: registrationInput.email,
      password: registrationInput.password,
    });

    expect(loginResponse.status).toBe(200);

    const response = await agent.get('/api/auth/me');

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      email: registrationInput.email,
      displayName: registrationInput.displayName,
    });
    expect(response.body.data).not.toHaveProperty('passwordHash');
  });

  it('rejects the current-user request without a valid session cookie', async () => {
    const app = createTestApp();

    const response = await browserRequest(app).get('/api/auth/me');

    expect(response.status).toBe(401);
    expect(response.body).toEqual({
      error: {
        code: 'UNAUTHENTICATED',
        message: 'Authentication required',
      },
    });
  });

  it('logs out, clears the cookie, and rejects reuse of the old session', async () => {
    const app = createTestApp();
    const agent = browserRequest(app);

    await agent.post('/api/auth/register').send(registrationInput);

    const loginResponse = await agent.post('/api/auth/login').send({
      email: registrationInput.email,
      password: registrationInput.password,
    });

    expect(loginResponse.status).toBe(200);

    // Save the original cookie to test session revocation later.
    const sessionCookie =
      loginResponse.headers['set-cookie']?.[0]?.split(';')[0];

    if (sessionCookie === undefined) {
      throw new Error('Expected login to set a session cookie');
    }

    const logoutResponse = await agent.post('/api/auth/logout');

    expect(logoutResponse.status).toBe(204);
    expect(logoutResponse.text).toBe('');

    const clearedCookie = logoutResponse.headers['set-cookie']?.[0];

    expect(clearedCookie).toContain('teamflow_session=;');
    expect(clearedCookie).toContain('Path=/');
    expect(clearedCookie).toContain('Expires=Thu, 01 Jan 1970');

    // The browser no longer has an authenticated session.
    const meResponse = await agent.get('/api/auth/me');

    expect(meResponse.status).toBe(401);

    // Even a copied cookie must fail after server-side revocation.
    const replayResponse = await agent
      .get('/api/auth/me')
      .set('Cookie', sessionCookie);

    expect(replayResponse.status).toBe(401);
    expect(replayResponse.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('allows repeated logout without an active session', async () => {
    const app = createTestApp();

    const firstResponse = await browserRequest(app).post('/api/auth/logout');

    const secondResponse = await browserRequest(app).post('/api/auth/logout');

    expect(firstResponse.status).toBe(204);
    expect(secondResponse.status).toBe(204);
  });

  describe('API origin protection', () => {
    it.each([
      { caseName: 'missing origin', origin: undefined },
      {
        caseName: 'untrusted origin',
        origin: 'https://untrusted.example',
      },
    ])('blocks a mutation with $caseName', async ({ origin }) => {
      const app = createTestApp();
      const agent = await authenticatedBrowserRequest(app);

      const mutation = agent
        .post('/api/tasks')
        .unset('Origin')
        .send({ title: 'This must not be created' });

      if (origin !== undefined) {
        mutation.set('Origin', origin);
      }

      const response = await mutation;

      expect(response.status).toBe(403);
      expect(response.body.error.code).toBe('UNTRUSTED_ORIGIN');

      const listResponse = await agent.get('/api/tasks');

      expect(listResponse.status).toBe(200);
      expect(listResponse.body.data).toEqual([]);
    });

    it('accepts the second configured origin', async () => {
      const app = createTestApp();
      const agent = await authenticatedBrowserRequest(app, TEST_ORIGINS[1]);

      const response = await agent.post('/api/tasks').send({
        title: 'Task from the second frontend',
      });

      expect(response.status).toBe(201);
    });
  });
});

describe('API CORS', () => {
  it.each(TEST_ORIGINS)(
    'allows credentialed responses for %s',
    async (origin) => {
      const app = createTestApp();

      const response = await request(app)
        .get('/api/health')
        .set('Origin', origin);

      expect(response.status).toBe(200);
      expect(response.headers['access-control-allow-origin']).toBe(origin);
      expect(response.headers['access-control-allow-credentials']).toBe('true');
      expect(response.headers.vary).toContain('Origin');
    }
  );

  it('handles a JSON POST preflight from a trusted origin', async () => {
    const app = createTestApp();

    const response = await request(app)
      .options('/api/tasks')
      .set('Origin', TEST_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'content-type');

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(TEST_ORIGIN);
    expect(response.headers['access-control-allow-credentials']).toBe('true');
    expect(
      (response.headers['access-control-allow-methods'] ?? '').split(',')
    ).toContain('POST');
    expect(
      (response.headers['access-control-allow-headers'] ?? '').toLowerCase()
    ).toBe('content-type');
  });

  it('does not grant CORS access to an untrusted origin', async () => {
    const app = createTestApp();

    const response = await request(app)
      .get('/api/health')
      .set('Origin', 'https://untrusted.example');

    expect(response.status).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('workspace API', () => {
  it('rejects anonymous workspace creation', async () => {
    const app = createTestApp();

    const response = await browserRequest(app)
      .post('/api/workspaces')
      .send({ name: 'Product Team' });

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({
      error: {
        code: 'UNAUTHENTICATED',
      },
    });
  });

  it('creates a normalized workspace for the authenticated user', async () => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const createWithOwner = vi.spyOn(repository, 'createWithOwner');
    const app = createTestApp(repository, userRepository);
    const agent = await authenticatedBrowserRequest(app);

    const meResponse = await agent.get('/api/auth/me').expect(200);

    const response = await agent
      .post('/api/workspaces')
      .send({ name: '  Product Team  ' });

    expect(response.status).toBe(201);
    expect(response.body.data).toMatchObject({
      id: expect.any(String),
      name: 'Product Team',
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });

    expect(createWithOwner).toHaveBeenCalledTimes(1);
    expect(createWithOwner).toHaveBeenCalledWith({
      name: 'Product Team',
      ownerId: meResponse.body.data.id,
    });
  });

  it.each([
    {
      caseName: 'a blank name',
      input: { name: '   ' },
    },
    {
      caseName: 'an oversized name',
      input: { name: 'x'.repeat(121) },
    },
    {
      caseName: 'a client-supplied owner',
      input: {
        name: 'Product Team',
        ownerId: '00000000-0000-4000-8000-000000000000',
      },
    },
    {
      caseName: 'a client-supplied role',
      input: {
        name: 'Product Team',
        role: 'admin',
      },
    },
  ])('rejects $caseName without calling storage', async ({ input }) => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const createWithOwner = vi.spyOn(repository, 'createWithOwner');
    const app = createTestApp(repository, userRepository);
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.post('/api/workspaces').send(input);

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
      },
    });

    expect(createWithOwner).not.toHaveBeenCalled();
  });

  it('rejects anonymous workspace listing', async () => {
    const app = createTestApp();

    const response = await browserRequest(app).get('/api/workspaces');

    expect(response.status).toBe(401);
    expect(response.body).toMatchObject({
      error: {
        code: 'UNAUTHENTICATED',
      },
    });
  });

  it('returns an empty list for a user without memberships', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.get('/api/workspaces').expect(200);

    expect(response.body).toEqual({
      data: [],
    });
  });

  it('lists only workspaces belonging to the authenticated user', async () => {
    const app = createTestApp();

    const alice = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'workspace-alice@example.com'
    );

    const bob = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'workspace-bob@example.com'
    );

    const aliceWorkspace = await alice
      .post('/api/workspaces')
      .send({ name: 'Alice Team' })
      .expect(201);

    const bobWorkspace = await bob
      .post('/api/workspaces')
      .send({ name: 'Bob Team' })
      .expect(201);

    const aliceList = await alice.get('/api/workspaces').expect(200);
    const bobList = await bob.get('/api/workspaces').expect(200);

    expect(aliceList.body).toEqual({
      data: [{ ...aliceWorkspace.body.data, role: 'owner' }],
    });

    expect(bobList.body).toEqual({
      data: [{ ...bobWorkspace.body.data, role: 'owner' }],
    });
  });

  it('rejects a client-supplied user filter before calling storage', async () => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const listForUser = vi.spyOn(repository, 'listForUser');
    const app = createTestApp(repository, userRepository);
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.get('/api/workspaces').query({
      userId: '00000000-0000-4000-8000-000000000000',
    });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
      },
    });

    expect(listForUser).not.toHaveBeenCalled();
  });
});

describe('workspace details API', () => {
  it('returns a workspace with the requesting member’s role', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const created = await agent
      .post('/api/workspaces')
      .send({ name: 'Product Team' })
      .expect(201);

    const response = await agent
      .get(`/api/workspaces/${created.body.data.id}`)
      .expect(200);

    expect(response.body).toEqual({
      data: {
        ...created.body.data,
        role: 'owner',
      },
    });
  });

  it('returns the same not-found response for inaccessible and missing workspaces', async () => {
    const app = createTestApp();

    const alice = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'workspace-alice@example.com'
    );

    const bob = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'workspace-bob@example.com'
    );

    const created = await alice
      .post('/api/workspaces')
      .send({ name: 'Alice Team' })
      .expect(201);

    const inaccessible = await bob
      .get(`/api/workspaces/${created.body.data.id}`)
      .expect(404);

    const missing = await bob
      .get('/api/workspaces/00000000-0000-4000-8000-000000000000')
      .expect(404);

    expect(inaccessible.body).toEqual({
      error: {
        code: 'WORKSPACE_NOT_FOUND',
        message: 'Workspace not found',
      },
    });

    expect(missing.body).toEqual(inaccessible.body);
  });

  it('rejects anonymous workspace reads', async () => {
    const app = createTestApp();

    const response = await browserRequest(app)
      .get('/api/workspaces/00000000-0000-4000-8000-000000000000')
      .expect(401);

    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects malformed IDs before the workspace lookup', async () => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const findForUser = vi.spyOn(repository, 'findForUser');
    const app = createTestApp(repository, userRepository);
    const agent = await authenticatedBrowserRequest(app);

    const response = await agent.get('/api/workspaces/not-a-uuid').expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(findForUser).not.toHaveBeenCalled();
  });
});

describe('workspace members API', () => {
  it('returns the authenticated owner’s public member summary', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const me = await agent.get('/api/auth/me').expect(200);

    const created = await agent
      .post('/api/workspaces')
      .send({ name: 'Product Team' })
      .expect(201);

    const response = await agent
      .get(`/api/workspaces/${created.body.data.id}/members`)
      .expect(200);

    expect(response.body).toEqual({
      data: [
        {
          id: expect.any(String),
          userId: me.body.data.id,
          displayName: me.body.data.displayName,
          role: 'owner',
          joinedAt: expect.any(String),
        },
      ],
    });
  });

  it('rejects anonymous member-list requests', async () => {
    const app = createTestApp();

    const response = await browserRequest(app)
      .get('/api/workspaces/00000000-0000-4000-8000-000000000000/members')
      .expect(401);

    expect(response.body).toEqual({
      error: {
        code: 'UNAUTHENTICATED',
        message: 'Authentication required',
      },
    });
  });

  it('returns the same 404 for inaccessible and missing rosters', async () => {
    const app = createTestApp();

    const alice = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'roster-alice@example.com'
    );

    const bob = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'roster-bob@example.com'
    );

    const created = await alice
      .post('/api/workspaces')
      .send({ name: 'Alice Team' })
      .expect(201);

    const inaccessible = await bob
      .get(`/api/workspaces/${created.body.data.id}/members`)
      .expect(404);

    const missing = await bob
      .get('/api/workspaces/00000000-0000-4000-8000-000000000000/members')
      .expect(404);

    expect(inaccessible.body).toEqual({
      error: {
        code: 'WORKSPACE_NOT_FOUND',
        message: 'Workspace not found',
      },
    });

    expect(missing.body).toEqual(inaccessible.body);
  });

  it.each([
    {
      caseName: 'a malformed workspace ID',
      workspaceId: 'not-a-uuid',
      query: {},
    },
    {
      caseName: 'a client-supplied user filter',
      workspaceId: '00000000-0000-4000-8000-000000000000',
      query: {
        userId: '00000000-0000-4000-8000-000000000001',
      },
    },
  ])(
    'rejects $caseName before calling storage',
    async ({ workspaceId, query }) => {
      const userRepository = new InMemoryUserRepository();
      const repository = new InMemoryWorkspaceRepository(userRepository);

      const listMembers = vi.spyOn(repository, 'listWorkspaceMembersForUser');

      const app = createTestApp(repository, userRepository);
      const agent = await authenticatedBrowserRequest(app);

      const response = await agent
        .get(`/api/workspaces/${workspaceId}/members`)
        .query(query)
        .expect(400);

      expect(response.body.error.code).toBe('VALIDATION_ERROR');
      expect(listMembers).not.toHaveBeenCalled();
    }
  );
});

describe('workspace rename API', () => {
  const missingWorkspaceId = '00000000-0000-4000-8000-000000000000';

  it('lets an owner rename a workspace and normalizes the name', async () => {
    const app = createTestApp();
    const agent = await authenticatedBrowserRequest(app);

    const created = await agent
      .post('/api/workspaces')
      .send({ name: 'Product Team' })
      .expect(201);

    const workspaceId = created.body.data.id;

    const renamed = await agent
      .patch(`/api/workspaces/${workspaceId}`)
      .send({ name: '  Platform Team  ' })
      .expect(200);

    expect(renamed.body).toEqual({
      data: {
        ...created.body.data,
        name: 'Platform Team',
        updatedAt: expect.any(String),
      },
    });

    const details = await agent
      .get(`/api/workspaces/${workspaceId}`)
      .expect(200);

    expect(details.body).toEqual({
      data: {
        ...renamed.body.data,
        role: 'owner',
      },
    });
  });

  it('rejects anonymous workspace renaming', async () => {
    const app = createTestApp();

    const response = await browserRequest(app)
      .patch(`/api/workspaces/${missingWorkspaceId}`)
      .send({ name: 'Platform Team' })
      .expect(401);

    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('returns the same 404 for inaccessible and missing workspaces', async () => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const renameForManager = vi.spyOn(repository, 'renameForManager');
    const app = createTestApp(repository, userRepository);

    const owner = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'rename-owner@example.com'
    );

    const outsider = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'rename-outsider@example.com'
    );

    const created = await owner
      .post('/api/workspaces')
      .send({ name: 'Owner Team' })
      .expect(201);

    const workspaceId = created.body.data.id;

    const inaccessible = await outsider
      .patch(`/api/workspaces/${workspaceId}`)
      .send({ name: 'Changed by outsider' })
      .expect(404);

    const missing = await outsider
      .patch(`/api/workspaces/${missingWorkspaceId}`)
      .send({ name: 'Missing Team' })
      .expect(404);

    expect(inaccessible.body).toEqual({
      error: {
        code: 'WORKSPACE_NOT_FOUND',
        message: 'Workspace not found',
      },
    });

    expect(missing.body).toEqual(inaccessible.body);
    expect(renameForManager).not.toHaveBeenCalled();

    const details = await owner
      .get(`/api/workspaces/${workspaceId}`)
      .expect(200);

    expect(details.body.data.name).toBe('Owner Team');
  });

  it.each([
    {
      caseName: 'a malformed workspace ID',
      workspaceId: 'not-a-uuid',
      input: { name: 'Platform Team' },
    },
    {
      caseName: 'a missing name',
      workspaceId: missingWorkspaceId,
      input: {},
    },
    {
      caseName: 'a blank name',
      workspaceId: missingWorkspaceId,
      input: { name: '   ' },
    },
    {
      caseName: 'an oversized name',
      workspaceId: missingWorkspaceId,
      input: { name: 'x'.repeat(121) },
    },
    {
      caseName: 'a client-supplied role',
      workspaceId: missingWorkspaceId,
      input: { name: 'Platform Team', role: 'owner' },
    },
    {
      caseName: 'a client-supplied user ID',
      workspaceId: missingWorkspaceId,
      input: {
        name: 'Platform Team',
        userId: '00000000-0000-4000-8000-000000000001',
      },
    },
  ])(
    'rejects $caseName before calling storage',
    async ({ workspaceId, input }) => {
      const userRepository = new InMemoryUserRepository();
      const repository = new InMemoryWorkspaceRepository(userRepository);

      const findForUser = vi.spyOn(repository, 'findForUser');
      const renameForManager = vi.spyOn(repository, 'renameForManager');

      const app = createTestApp(repository, userRepository);
      const agent = await authenticatedBrowserRequest(app);

      const response = await agent
        .patch(`/api/workspaces/${workspaceId}`)
        .send(input)
        .expect(400);

      expect(response.body.error.code).toBe('VALIDATION_ERROR');
      expect(findForUser).not.toHaveBeenCalled();
      expect(renameForManager).not.toHaveBeenCalled();
    }
  );

  it('rejects renaming when the requester has the member role', async () => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const app = createTestApp(repository, userRepository);
    const agent = await authenticatedBrowserRequest(app);

    const created = await agent
      .post('/api/workspaces')
      .send({ name: 'Product Team' })
      .expect(201);

    // Simulate the membership lookup reporting a regular member.
    vi.spyOn(repository, 'findForUser').mockResolvedValueOnce({
      ...created.body.data,
      role: 'member',
    });

    const renameForManager = vi.spyOn(repository, 'renameForManager');

    const response = await agent
      .patch(`/api/workspaces/${created.body.data.id}`)
      .send({ name: 'Platform Team' })
      .expect(403);

    expect(response.body).toEqual({
      error: {
        code: 'WORKSPACE_FORBIDDEN',
        message: 'You do not have permission to rename this workspace',
      },
    });

    expect(renameForManager).not.toHaveBeenCalled();
  });

  it('returns 404 when the guarded update no longer matches', async () => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const app = createTestApp(repository, userRepository);
    const agent = await authenticatedBrowserRequest(app);

    const created = await agent
      .post('/api/workspaces')
      .send({ name: 'Product Team' })
      .expect(201);

    const renameForManager = vi
      .spyOn(repository, 'renameForManager')
      .mockResolvedValueOnce(null);

    const response = await agent
      .patch(`/api/workspaces/${created.body.data.id}`)
      .send({ name: 'Platform Team' })
      .expect(404);

    expect(response.body).toEqual({
      error: {
        code: 'WORKSPACE_NOT_FOUND',
        message: 'Workspace not found',
      },
    });

    expect(renameForManager).toHaveBeenCalledTimes(1);
  });
});

describe('workspace member creation API', () => {
  const missingWorkspaceId = '00000000-0000-4000-8000-000000000000';

  it('adds a registered user by normalized email and grants workspace access', async () => {
    const app = createTestApp();

    const owner = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'member-owner@example.com'
    );

    const target = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'new-member@example.com'
    );

    const targetMe = await target.get('/api/auth/me').expect(200);

    const created = await owner
      .post('/api/workspaces')
      .send({ name: 'Product Team' })
      .expect(201);

    const workspaceId = created.body.data.id;

    await target.get(`/api/workspaces/${workspaceId}`).expect(404);

    const added = await owner
      .post(`/api/workspaces/${workspaceId}/members`)
      .send({ email: '  NEW-MEMBER@example.com  ' })
      .expect(201);

    expect(added.body).toEqual({
      data: {
        id: expect.any(String),
        userId: targetMe.body.data.id,
        displayName: targetMe.body.data.displayName,
        role: 'member',
        joinedAt: expect.any(String),
      },
    });

    const details = await target
      .get(`/api/workspaces/${workspaceId}`)
      .expect(200);

    expect(details.body.data).toMatchObject({
      id: workspaceId,
      name: 'Product Team',
      role: 'member',
    });

    const workspaces = await target.get('/api/workspaces').expect(200);

    expect(workspaces.body.data).toEqual([
      {
        ...created.body.data,
        role: 'member',
      },
    ]);

    const roster = await owner
      .get(`/api/workspaces/${workspaceId}/members`)
      .expect(200);

    expect(roster.body.data).toHaveLength(2);
    expect(roster.body.data).toContainEqual(added.body.data);
  });

  it('rejects duplicate membership without creating another row', async () => {
    const app = createTestApp();
    const owner = await authenticatedBrowserRequest(app);

    await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'duplicate-member@example.com'
    );

    const created = await owner
      .post('/api/workspaces')
      .send({ name: 'Product Team' })
      .expect(201);

    const membersPath = `/api/workspaces/${created.body.data.id}/members`;

    await owner
      .post(membersPath)
      .send({ email: 'duplicate-member@example.com' })
      .expect(201);

    const duplicate = await owner
      .post(membersPath)
      .send({ email: 'duplicate-member@example.com' })
      .expect(409);

    expect(duplicate.body).toEqual({
      error: {
        code: 'WORKSPACE_MEMBER_ALREADY_EXISTS',
        message: 'User is already a member of this workspace',
      },
    });

    const roster = await owner.get(membersPath).expect(200);

    expect(roster.body.data).toHaveLength(2);
  });

  it('rejects regular members before looking up the target email', async () => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const app = createTestApp(repository, userRepository);

    const owner = await authenticatedBrowserRequest(app);

    const member = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'regular-member@example.com'
    );

    const created = await owner
      .post('/api/workspaces')
      .send({ name: 'Product Team' })
      .expect(201);

    const membersPath = `/api/workspaces/${created.body.data.id}/members`;

    await owner
      .post(membersPath)
      .send({ email: 'regular-member@example.com' })
      .expect(201);

    const findByEmail = vi.spyOn(userRepository, 'findByEmail');
    const addMember = vi.spyOn(repository, 'addMemberForManager');

    const response = await member
      .post(membersPath)
      .send({ email: 'someone-else@example.com' })
      .expect(403);

    expect(response.body).toEqual({
      error: {
        code: 'WORKSPACE_FORBIDDEN',
        message: 'You do not have permission to add workspace members',
      },
    });

    expect(findByEmail).not.toHaveBeenCalled();
    expect(addMember).not.toHaveBeenCalled();
  });

  it('rejects anonymous membership creation', async () => {
    const app = createTestApp();

    const response = await browserRequest(app)
      .post('/api/workspaces/00000000-0000-4000-8000-000000000000/members')
      .send({ email: 'new-member@example.com' })
      .expect(401);

    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it('returns 404 when the target email has no registered account', async () => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const app = createTestApp(repository, userRepository);
    const owner = await authenticatedBrowserRequest(app);

    const created = await owner
      .post('/api/workspaces')
      .send({ name: 'Product Team' })
      .expect(201);

    const addMember = vi.spyOn(repository, 'addMemberForManager');

    const response = await owner
      .post(`/api/workspaces/${created.body.data.id}/members`)
      .send({ email: 'missing-account@example.com' })
      .expect(404);

    expect(response.body).toEqual({
      error: {
        code: 'USER_NOT_FOUND',
        message: 'No registered user was found with this email',
      },
    });

    expect(addMember).not.toHaveBeenCalled();
  });

  it.each([
    {
      caseName: 'a malformed workspace ID',
      workspaceId: 'not-a-uuid',
      input: { email: 'target@example.com' },
    },
    {
      caseName: 'a missing email',
      workspaceId: missingWorkspaceId,
      input: {},
    },
    {
      caseName: 'a blank email',
      workspaceId: missingWorkspaceId,
      input: { email: '   ' },
    },
    {
      caseName: 'an invalid email',
      workspaceId: missingWorkspaceId,
      input: { email: 'not-an-email' },
    },
    {
      caseName: 'a client-supplied role',
      workspaceId: missingWorkspaceId,
      input: {
        email: 'target@example.com',
        role: 'owner',
      },
    },
    {
      caseName: 'a client-supplied user ID',
      workspaceId: missingWorkspaceId,
      input: {
        email: 'target@example.com',
        userId: '00000000-0000-4000-8000-000000000001',
      },
    },
  ])(
    'rejects $caseName before calling storage',
    async ({ workspaceId, input }) => {
      const userRepository = new InMemoryUserRepository();
      const repository = new InMemoryWorkspaceRepository(userRepository);
      const app = createTestApp(repository, userRepository);
      const agent = await authenticatedBrowserRequest(app);

      const findForUser = vi.spyOn(repository, 'findForUser');
      const findByEmail = vi.spyOn(userRepository, 'findByEmail');
      const addMember = vi.spyOn(repository, 'addMemberForManager');

      const response = await agent
        .post(`/api/workspaces/${workspaceId}/members`)
        .send(input)
        .expect(400);

      expect(response.body.error.code).toBe('VALIDATION_ERROR');
      expect(findForUser).not.toHaveBeenCalled();
      expect(findByEmail).not.toHaveBeenCalled();
      expect(addMember).not.toHaveBeenCalled();
    }
  );

  it('returns the same 404 for inaccessible and missing workspaces', async () => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const app = createTestApp(repository, userRepository);

    const owner = await authenticatedBrowserRequest(app);

    const outsider = await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'members-outsider@example.com'
    );

    const created = await owner
      .post('/api/workspaces')
      .send({ name: 'Private Team' })
      .expect(201);

    const findByEmail = vi.spyOn(userRepository, 'findByEmail');
    const addMember = vi.spyOn(repository, 'addMemberForManager');

    const inaccessible = await outsider
      .post(`/api/workspaces/${created.body.data.id}/members`)
      .send({ email: 'target@example.com' })
      .expect(404);

    const missing = await outsider
      .post(`/api/workspaces/${missingWorkspaceId}/members`)
      .send({ email: 'target@example.com' })
      .expect(404);

    expect(inaccessible.body).toEqual({
      error: {
        code: 'WORKSPACE_NOT_FOUND',
        message: 'Workspace not found',
      },
    });

    expect(missing.body).toEqual(inaccessible.body);
    expect(findByEmail).not.toHaveBeenCalled();
    expect(addMember).not.toHaveBeenCalled();
  });

  it('returns 404 when the required connections are no longer available', async () => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const app = createTestApp(repository, userRepository);
    const owner = await authenticatedBrowserRequest(app);

    await authenticatedBrowserRequest(
      app,
      TEST_ORIGIN,
      'unavailable-member@example.com'
    );

    const created = await owner
      .post('/api/workspaces')
      .send({ name: 'Product Team' })
      .expect(201);

    const addMember = vi
      .spyOn(repository, 'addMemberForManager')
      .mockResolvedValueOnce({ status: 'unavailable' });

    const response = await owner
      .post(`/api/workspaces/${created.body.data.id}/members`)
      .send({ email: 'unavailable-member@example.com' })
      .expect(404);

    expect(response.body).toEqual({
      error: {
        code: 'MEMBERSHIP_UNAVAILABLE',
        message: 'Workspace or user is no longer available for this operation',
      },
    });

    expect(addMember).toHaveBeenCalledTimes(1);
  });
});

describe('workspace member role API', () => {
  const missingId = '00000000-0000-4000-8000-000000000001';
  const samplePath = `/api/workspaces/${missingId}/members/${missingId}`;

  it('promotes and demotes a member with the same session', async () => {
    const fixture = await createWorkspaceMembershipFixture();

    const memberPath =
      `/api/workspaces/${fixture.workspaceId}/members/` + fixture.membership.id;

    const promoted = await fixture.owner
      .patch(memberPath)
      .send({ role: 'admin' })
      .expect(200);

    expect(promoted.body).toEqual({
      data: {
        ...fixture.membership,
        role: 'admin',
      },
    });

    // The existing member session now has admin permissions.
    await fixture.member
      .patch(`/api/workspaces/${fixture.workspaceId}`)
      .send({ name: 'Renamed by admin' })
      .expect(200);

    const demoted = await fixture.owner
      .patch(memberPath)
      .send({ role: 'member' })
      .expect(200);

    expect(demoted.body).toEqual({
      data: fixture.membership,
    });

    // The same session loses admin permissions after demotion.
    await fixture.member
      .patch(`/api/workspaces/${fixture.workspaceId}`)
      .send({ name: 'Should be rejected' })
      .expect(403);
  });

  it.each(['member', 'admin'] as const)(
    'rejects role changes requested by an %s',
    async (role) => {
      const fixture = await createWorkspaceMembershipFixture();

      const memberPath =
        `/api/workspaces/${fixture.workspaceId}/members/` +
        fixture.membership.id;

      if (role === 'admin') {
        await fixture.owner
          .patch(memberPath)
          .send({ role: 'admin' })
          .expect(200);
      }

      const updateRole = vi.spyOn(
        fixture.repository,
        'updateMemberRoleForOwner'
      );

      const response = await fixture.member
        .patch(memberPath)
        .send({ role: role === 'member' ? 'admin' : 'member' })
        .expect(403);

      expect(response.body.error.code).toBe('WORKSPACE_FORBIDDEN');
      expect(updateRole).not.toHaveBeenCalled();
    }
  );

  it('rejects anonymous role changes', async () => {
    const app = createTestApp();

    const response = await browserRequest(app)
      .patch(samplePath)
      .send({ role: 'admin' })
      .expect(401);

    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it.each([
    {
      caseName: 'a malformed workspace ID',
      path: `/api/workspaces/not-a-uuid/members/${missingId}`,
      input: { role: 'admin' },
    },
    {
      caseName: 'a malformed membership ID',
      path: `/api/workspaces/${missingId}/members/not-a-uuid`,
      input: { role: 'admin' },
    },
    {
      caseName: 'a missing role',
      path: samplePath,
      input: {},
    },
    {
      caseName: 'the owner role',
      path: samplePath,
      input: { role: 'owner' },
    },
    {
      caseName: 'a client-supplied requester ID',
      path: samplePath,
      input: {
        role: 'admin',
        requesterId: missingId,
      },
    },
  ])('rejects $caseName before calling storage', async ({ path, input }) => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);
    const app = createTestApp(repository, userRepository);
    const owner = await authenticatedBrowserRequest(app);

    const findForUser = vi.spyOn(repository, 'findForUser');
    const updateRole = vi.spyOn(repository, 'updateMemberRoleForOwner');

    const response = await owner.patch(path).send(input).expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(findForUser).not.toHaveBeenCalled();
    expect(updateRole).not.toHaveBeenCalled();
  });

  it('returns the same 404 for inaccessible and missing workspaces', async () => {
    const fixture = await createWorkspaceMembershipFixture();

    const outsider = await authenticatedBrowserRequest(
      fixture.app,
      TEST_ORIGIN,
      'role-outsider@example.com'
    );

    const updateRole = vi.spyOn(fixture.repository, 'updateMemberRoleForOwner');

    for (const workspaceId of [fixture.workspaceId, missingId]) {
      const response = await outsider
        .patch(
          `/api/workspaces/${workspaceId}/members/` + fixture.membership.id
        )
        .send({ role: 'admin' })
        .expect(404);

      expect(response.body).toEqual({
        error: {
          code: 'WORKSPACE_NOT_FOUND',
          message: 'Workspace not found',
        },
      });
    }

    expect(updateRole).not.toHaveBeenCalled();
  });

  it('returns 404 when the guarded write no longer matches', async () => {
    const fixture = await createWorkspaceMembershipFixture();

    const updateRole = vi
      .spyOn(fixture.repository, 'updateMemberRoleForOwner')
      .mockResolvedValueOnce(null);

    const response = await fixture.owner
      .patch(
        `/api/workspaces/${fixture.workspaceId}/members/` +
          fixture.membership.id
      )
      .send({ role: 'admin' })
      .expect(404);

    expect(response.body.error.code).toBe('MEMBERSHIP_UNAVAILABLE');
    expect(updateRole).toHaveBeenCalledOnce();
  });
});

describe('workspace member removal API', () => {
  const missingId = '00000000-0000-4000-8000-000000000001';
  const samplePath = `/api/workspaces/${missingId}/members/${missingId}`;

  it.each(['member', 'admin'] as const)(
    'removes a %s and revokes workspace access',
    async (role) => {
      const fixture = await createWorkspaceMembershipFixture();

      const workspacePath = `/api/workspaces/${fixture.workspaceId}`;
      const membersPath = `${workspacePath}/members`;
      const memberPath = `${membersPath}/${fixture.membership.id}`;

      if (role === 'admin') {
        await fixture.owner
          .patch(memberPath)
          .send({ role: 'admin' })
          .expect(200);
      }

      const before = await fixture.member.get(workspacePath).expect(200);

      expect(before.body.data.role).toBe(role);

      const removed = await fixture.owner.delete(memberPath).expect(204);

      expect(removed.text).toBe('');

      const roster = await fixture.owner.get(membersPath).expect(200);

      expect(roster.body.data).toHaveLength(1);
      expect(roster.body.data[0]).toMatchObject({
        role: 'owner',
      });

      await fixture.member.get(workspacePath).expect(404);
      await fixture.member.get(membersPath).expect(404);

      const workspaces = await fixture.member
        .get('/api/workspaces')
        .expect(200);

      expect(workspaces.body.data).not.toContainEqual(
        expect.objectContaining({
          id: fixture.workspaceId,
        })
      );

      const account = await fixture.member.get('/api/auth/me').expect(200);

      expect(account.body.data.id).toBe(fixture.membership.userId);

      const repeated = await fixture.owner.delete(memberPath).expect(404);

      expect(repeated.body.error.code).toBe('MEMBERSHIP_UNAVAILABLE');
    }
  );

  it.each(['member', 'admin'] as const)(
    'rejects removal requested by a requester with the %s role',
    async (role) => {
      const fixture = await createWorkspaceMembershipFixture();

      const memberPath =
        `/api/workspaces/${fixture.workspaceId}/members/` +
        fixture.membership.id;

      if (role === 'admin') {
        await fixture.owner
          .patch(memberPath)
          .send({ role: 'admin' })
          .expect(200);
      }

      const removeMember = vi.spyOn(fixture.repository, 'removeMemberForOwner');

      const response = await fixture.member.delete(memberPath).expect(403);

      expect(response.body.error.code).toBe('WORKSPACE_FORBIDDEN');

      expect(removeMember).not.toHaveBeenCalled();
    }
  );

  it('rejects anonymous membership removal', async () => {
    const app = createTestApp();

    const response = await browserRequest(app).delete(samplePath).expect(401);

    expect(response.body.error.code).toBe('UNAUTHENTICATED');
  });

  it.each([
    {
      caseName: 'a malformed workspace ID',
      path: `/api/workspaces/not-a-uuid/members/${missingId}`,
    },
    {
      caseName: 'a malformed membership ID',
      path: `/api/workspaces/${missingId}/members/not-a-uuid`,
    },
  ])('rejects $caseName before calling workspace storage', async ({ path }) => {
    const userRepository = new InMemoryUserRepository();
    const repository = new InMemoryWorkspaceRepository(userRepository);

    const app = createTestApp(repository, userRepository);
    const owner = await authenticatedBrowserRequest(app);

    const findForUser = vi.spyOn(repository, 'findForUser');
    const removeMember = vi.spyOn(repository, 'removeMemberForOwner');

    const response = await owner.delete(path).expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(findForUser).not.toHaveBeenCalled();
    expect(removeMember).not.toHaveBeenCalled();
  });

  it('returns the same 404 for inaccessible and missing workspaces', async () => {
    const fixture = await createWorkspaceMembershipFixture();

    const outsider = await authenticatedBrowserRequest(
      fixture.app,
      TEST_ORIGIN,
      'removal-outsider@example.com'
    );

    const removeMember = vi.spyOn(fixture.repository, 'removeMemberForOwner');

    for (const workspaceId of [fixture.workspaceId, missingId]) {
      const response = await outsider
        .delete(
          `/api/workspaces/${workspaceId}/members/` + fixture.membership.id
        )
        .expect(404);

      expect(response.body).toEqual({
        error: {
          code: 'WORKSPACE_NOT_FOUND',
          message: 'Workspace not found',
        },
      });
    }

    expect(removeMember).not.toHaveBeenCalled();
  });

  it('protects the owner membership through the HTTP endpoint', async () => {
    const fixture = await createWorkspaceMembershipFixture();

    const membersPath = `/api/workspaces/${fixture.workspaceId}/members`;

    const before = await fixture.owner.get(membersPath).expect(200);

    const members: readonly WorkspaceMemberSummary[] = before.body.data;

    const ownerMembership = members.find(
      (membership) => membership.role === 'owner'
    );

    if (ownerMembership === undefined) {
      throw new Error('Expected an owner membership');
    }

    const response = await fixture.owner
      .delete(`${membersPath}/${ownerMembership.id}`)
      .expect(404);

    expect(response.body.error.code).toBe('MEMBERSHIP_UNAVAILABLE');

    const after = await fixture.owner.get(membersPath).expect(200);

    expect(after.body.data).toEqual(before.body.data);
  });
});

describe('workspace task listing API', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000100';
  const path = `/api/workspaces/${workspaceId}/tasks`;

  function createFixture(
    result: WorkspaceTaskPage | null = { items: [], total: 0 }
  ) {
    const listForMember = vi
      .fn<WorkspaceTaskRepository['listForMember']>()
      .mockResolvedValue(result);

    const userRepository = new InMemoryUserRepository();

    const app = createTestApp(undefined, userRepository, {
      listForMember,
      async createForMember() {
        return null;
      },
      async updateForUser() {
        return null;
      },
      async deleteForUser() {
        return false;
      },
    });

    return { app, listForMember, userRepository };
  }

  it('rejects an anonymous request before calling task storage', async () => {
    const fixture = createFixture();

    const response = await browserRequest(fixture.app).get(path).expect(401);

    expect(response.body.error.code).toBe('UNAUTHENTICATED');
    expect(fixture.listForMember).not.toHaveBeenCalled();
  });

  it('uses the session user and normalized query and returns pagination metadata', async () => {
    const task = {
      id: '00000000-0000-4000-8000-000000000101',
      workspaceId,
      createdById: '00000000-0000-4000-8000-000000000102',
      title: 'Ship workspace tasks',
      description: null,
      status: 'done',
      createdAt: '2026-11-16T00:00:00.000Z',
      updatedAt: '2026-11-16T00:00:00.000Z',
    } satisfies WorkspaceTask;

    const fixture = createFixture({
      items: [task],
      total: 6,
    });

    const agent = await authenticatedBrowserRequest(fixture.app);

    const user = await fixture.userRepository.findByEmail(
      'task-owner@example.com'
    );

    if (user === null) {
      throw new Error('Expected the authenticated fixture user');
    }

    const response = await agent
      .get(path)
      .query({
        status: 'done',
        search: ' ship ',
        page: '2',
        pageSize: '5',
      })
      .expect(200);

    expect(fixture.listForMember).toHaveBeenCalledTimes(1);

    expect(fixture.listForMember).toHaveBeenCalledWith(user.id, workspaceId, {
      status: 'done',
      search: 'ship',
      page: 2,
      pageSize: 5,
    });

    expect(response.body).toEqual({
      data: [task],
      meta: {
        page: 2,
        pageSize: 5,
        total: 6,
        totalPages: 2,
      },
    });
  });

  it('applies pagination defaults and returns an accessible empty page', async () => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent.get(path).expect(200);

    expect(fixture.listForMember).toHaveBeenCalledWith(
      expect.any(String),
      workspaceId,
      {
        page: 1,
        pageSize: 20,
      }
    );

    expect(response.body).toEqual({
      data: [],
      meta: {
        page: 1,
        pageSize: 20,
        total: 0,
        totalPages: 0,
      },
    });
  });

  it('maps an unavailable workspace to the application 404 response', async () => {
    const fixture = createFixture(null);
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent.get(path).expect(404);

    expect(fixture.listForMember).toHaveBeenCalledTimes(1);

    expect(response.body).toEqual({
      error: {
        code: 'WORKSPACE_NOT_FOUND',
        message: 'Workspace not found',
      },
    });
  });

  it('rejects a malformed workspace ID before calling task storage', async () => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent
      .get('/api/workspaces/not-a-uuid/tasks')
      .expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(fixture.listForMember).not.toHaveBeenCalled();
  });

  it.each([
    {
      caseName: 'an unsupported status',
      query: { status: 'archived' },
    },
    {
      caseName: 'a page below one',
      query: { page: '0' },
    },
    {
      caseName: 'an excessive page size',
      query: { pageSize: '101' },
    },
    {
      caseName: 'a whitespace-only search',
      query: { search: '   ' },
    },
    {
      caseName: 'a client-supplied user ID',
      query: {
        userId: '00000000-0000-4000-8000-000000000103',
      },
    },
  ])('rejects $caseName before calling task storage', async ({ query }) => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent.get(path).query(query).expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(fixture.listForMember).not.toHaveBeenCalled();
  });
});

describe('workspace task creation API', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000200';
  const path = `/api/workspaces/${workspaceId}/tasks`;

  function createFixture() {
    const createForMember = vi
      .fn<WorkspaceTaskRepository['createForMember']>()
      .mockResolvedValue(null);

    const userRepository = new InMemoryUserRepository();

    const app = createTestApp(undefined, userRepository, {
      async listForMember() {
        return null;
      },
      createForMember,
      async updateForUser() {
        return null;
      },
      async deleteForUser() {
        return false;
      },
    });

    return { app, createForMember, userRepository };
  }

  it.each([
    {
      caseName: 'trims the description',
      body: {
        title: '  Plan release  ',
        description: '  Release details  ',
      },
      expectedDescription: 'Release details',
    },
    {
      caseName: 'defaults an omitted description to null',
      body: {
        title: '  Plan release  ',
      },
      expectedDescription: null,
    },
  ])('creates a task and $caseName', async ({ body, expectedDescription }) => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const user = await fixture.userRepository.findByEmail(
      'task-owner@example.com'
    );

    if (user === null) {
      throw new Error('Expected the authenticated fixture user');
    }

    const task = {
      id: '00000000-0000-4000-8000-000000000201',
      workspaceId,
      createdById: user.id,
      title: 'Plan release',
      description: expectedDescription,
      status: 'todo',
      createdAt: '2026-11-18T00:00:00.000Z',
      updatedAt: '2026-11-18T00:00:00.000Z',
    } satisfies WorkspaceTask;

    fixture.createForMember.mockResolvedValue(task);

    const response = await agent.post(path).send(body).expect(201);

    expect(fixture.createForMember).toHaveBeenCalledTimes(1);

    expect(fixture.createForMember).toHaveBeenCalledWith(user.id, workspaceId, {
      title: 'Plan release',
      description: expectedDescription,
    });

    expect(response.body).toEqual({
      data: task,
    });
  });

  it('rejects an anonymous request before calling task storage', async () => {
    const fixture = createFixture();

    const response = await browserRequest(fixture.app)
      .post(path)
      .send({ title: 'Plan release' })
      .expect(401);

    expect(response.body.error.code).toBe('UNAUTHENTICATED');
    expect(fixture.createForMember).not.toHaveBeenCalled();
  });

  it('rejects an untrusted origin before calling task storage', async () => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent
      .post(path)
      .set('Origin', 'https://untrusted.example')
      .send({ title: 'Plan release' })
      .expect(403);

    expect(response.body.error.code).toBe('UNTRUSTED_ORIGIN');
    expect(fixture.createForMember).not.toHaveBeenCalled();
  });

  it('rejects a malformed workspace ID before calling task storage', async () => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent
      .post('/api/workspaces/not-a-uuid/tasks')
      .send({ title: 'Plan release' })
      .expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(fixture.createForMember).not.toHaveBeenCalled();
  });

  it.each([
    {
      caseName: 'a missing title',
      body: {},
    },
    {
      caseName: 'a whitespace-only title',
      body: { title: '   ' },
    },
    {
      caseName: 'an excessive title length',
      body: { title: 'x'.repeat(121) },
    },
    {
      caseName: 'an excessive description length',
      body: {
        title: 'Plan release',
        description: 'x'.repeat(1_001),
      },
    },
    {
      caseName: 'a client-supplied creator',
      body: {
        title: 'Plan release',
        createdById: '00000000-0000-4000-8000-000000000202',
      },
    },
    {
      caseName: 'a client-supplied workspace',
      body: {
        title: 'Plan release',
        workspaceId,
      },
    },
    {
      caseName: 'a client-supplied status',
      body: {
        title: 'Plan release',
        status: 'done',
      },
    },
  ])('rejects $caseName before calling task storage', async ({ body }) => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent.post(path).send(body).expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(fixture.createForMember).not.toHaveBeenCalled();
  });

  it('returns the application 404 response when creation is unavailable', async () => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent
      .post(path)
      .send({ title: 'Plan release' })
      .expect(404);

    expect(fixture.createForMember).toHaveBeenCalledTimes(1);

    expect(response.body).toEqual({
      error: {
        code: 'WORKSPACE_NOT_FOUND',
        message: 'Workspace not found',
      },
    });
  });
});

describe('workspace task updates API', () => {
  const workspaceId = '00000000-0000-4000-8000-000000000300';
  const taskId = '00000000-0000-4000-8000-000000000301';
  const path = `/api/workspaces/${workspaceId}/tasks/${taskId}`;

  function createFixture() {
    const updateForUser = vi
      .fn<WorkspaceTaskRepository['updateForUser']>()
      .mockResolvedValue(null);

    const userRepository = new InMemoryUserRepository();

    const deleteForUser = vi.fn<WorkspaceTaskRepository['deleteForUser']>();

    const app = createTestApp(undefined, userRepository, {
      async listForMember() {
        return null;
      },
      async createForMember() {
        return null;
      },
      updateForUser,
      deleteForUser,
    });

    return { app, userRepository, updateForUser, deleteForUser };
  }

  it('uses the session identity and returns the updated task', async () => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const user = await fixture.userRepository.findByEmail(
      'task-owner@example.com'
    );

    if (user === null) {
      throw new Error('Expected the authenticated fixture user');
    }

    const task = {
      id: taskId,
      workspaceId,
      createdById: user.id,
      title: 'Status task',
      description: null,
      status: 'done',
      createdAt: '2026-11-23T00:00:00.000Z',
      updatedAt: '2026-11-23T01:00:00.000Z',
    } satisfies WorkspaceTask;

    fixture.updateForUser.mockResolvedValue(task);

    const response = await agent
      .patch(path)
      .send({ status: 'done' })
      .expect(200);

    expect(fixture.updateForUser).toHaveBeenCalledOnce();
    expect(fixture.updateForUser).toHaveBeenCalledWith(
      user.id,
      workspaceId,
      taskId,
      { status: 'done' }
    );

    expect(response.body).toEqual({ data: task });
  });

  it('rejects an invalid status before calling storage', async () => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent
      .patch(path)
      .send({ status: 'blocked' })
      .expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(fixture.updateForUser).not.toHaveBeenCalled();
  });

  it('returns the application error when the task is unavailable', async () => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent
      .patch(path)
      .send({ status: 'done' })
      .expect(404);

    expect(response.body.error.code).toBe('TASK_UNAVAILABLE');
    expect(fixture.updateForUser).toHaveBeenCalledOnce();
  });

  it('normalizes task details and allows clearing the description', async () => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const user = await fixture.userRepository.findByEmail(
      'task-owner@example.com'
    );

    if (user === null) {
      throw new Error('Expected the authenticated fixture user');
    }

    const task = {
      id: taskId,
      workspaceId,
      createdById: user.id,
      title: 'Prepare the release',
      description: null,
      status: 'in_progress',
      createdAt: '2026-11-23T00:00:00.000Z',
      updatedAt: '2026-11-24T00:00:00.000Z',
    } satisfies WorkspaceTask;

    fixture.updateForUser.mockResolvedValue(task);

    const response = await agent
      .patch(path)
      .send({
        title: '  Prepare the release  ',
        description: null,
      })
      .expect(200);

    expect(fixture.updateForUser).toHaveBeenCalledWith(
      user.id,
      workspaceId,
      taskId,
      {
        title: 'Prepare the release',
        description: null,
      }
    );

    expect(response.body).toEqual({ data: task });
  });

  it.each([
    {},
    { title: '   ' },
    { title: 'x'.repeat(121) },
    { title: 'Valid title', ownerId: 'client-supplied-user' },
  ])('rejects invalid task edits: %j', async (body) => {
    const fixture = createFixture();
    const agent = await authenticatedBrowserRequest(fixture.app);

    const response = await agent.patch(path).send(body).expect(400);

    expect(response.body.error.code).toBe('VALIDATION_ERROR');
    expect(fixture.updateForUser).not.toHaveBeenCalled();
  });

  it.each([
    { deleted: true, status: 204 },
    { deleted: false, status: 404 },
  ])(
    'returns $status for a workspace task delete',
    async ({ deleted, status }) => {
      const fixture = createFixture();
      const agent = await authenticatedBrowserRequest(fixture.app);
      const user = await fixture.userRepository.findByEmail(
        'task-owner@example.com'
      );

      if (user === null) {
        throw new Error('Expected the authenticated fixture user');
      }

      fixture.deleteForUser.mockResolvedValue(deleted);

      const response = await agent.delete(path).expect(status);

      expect(fixture.deleteForUser).toHaveBeenCalledWith(
        user.id,
        workspaceId,
        taskId
      );

      if (deleted) {
        expect(response.text).toBe('');
      } else {
        expect(response.body.error.code).toBe('TASK_UNAVAILABLE');
      }
    }
  );
});
