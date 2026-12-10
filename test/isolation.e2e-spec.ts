/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment */
/**
 * End-to-end proof of the identity, isolation and RBAC guarantees, against a real
 * Postgres enforcing RLS as the unprivileged app role. Run with: yarn test:e2e
 *
 * Every case here was either a documented guarantee or a defect found by running
 * this suite against a live database for the first time (2026-09-26 audit).
 */
import {
  Harness,
  addUser,
  offer,
  bearer,
  bootHarness,
  provision,
  signIn,
  uniq,
} from './harness';

describe('Identity, isolation and RBAC (e2e)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootHarness();
  });

  afterAll(async () => {
    await h.close();
  });

  describe('sign-in', () => {
    it('lists the businesses a user belongs to, with their capabilities', async () => {
      // Regression: the business row was unreadable under the user-only scope, so
      // the workspace picker — and therefore every customer sign-in — failed.
      const owner = await provision(h, { canBuy: true, canSell: true });
      const login = await h.http
        .post('/auth/login')
        .send({ email: owner.email, password: owner.password })
        .expect(200);

      const res = await h.http
        .get('/auth/memberships')
        .set(bearer(login.body.identityToken))
        .expect(200);

      expect(res.body).toHaveLength(1);
      expect(res.body[0].business).toMatchObject({
        id: owner.businessId,
        canBuy: true,
        canSell: true,
        status: 'ACTIVE',
      });
    });

    it('answers an unknown email exactly like a wrong password', async () => {
      const owner = await provision(h);
      const unknown = await h.http
        .post('/auth/login')
        .send({ email: `nobody-${uniq()}@ex.com`, password: 'whatever-123' })
        .expect(401);
      const wrong = await h.http
        .post('/auth/login')
        .send({ email: owner.email, password: 'wrong-password-1' })
        .expect(401);
      expect(unknown.body.message).toEqual(wrong.body.message);
    });

    it('rotates refresh tokens once, even when two refreshes race', async () => {
      const owner = await provision(h);
      const session = await signIn(h, owner);

      const results = await Promise.all([
        h.http
          .post('/auth/refresh')
          .send({ refreshToken: session.refreshToken }),
        h.http
          .post('/auth/refresh')
          .send({ refreshToken: session.refreshToken }),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 401]);

      // The spent token stays spent.
      await h.http
        .post('/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(401);
    });

    it('logs out only with the real refresh token', async () => {
      const owner = await provision(h);
      const session = await signIn(h, owner);
      const [sessionId] = session.refreshToken.split('.');

      // Knowing the session id is not enough to end someone's session.
      await h.http
        .post('/auth/logout')
        .send({ refreshToken: `${sessionId}.not-the-secret` })
        .expect(200);
      const rotated = await h.http
        .post('/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(200);

      await h.http
        .post('/auth/logout')
        .send({ refreshToken: rotated.body.refreshToken })
        .expect(200);
      await h.http
        .post('/auth/refresh')
        .send({ refreshToken: rotated.body.refreshToken })
        .expect(401);
    });

    it('ends every session when staff reset a password', async () => {
      const owner = await provision(h);
      const session = await signIn(h, owner);

      await h.http
        .patch(`/platform/v1/users/${owner.membershipId}`)
        .set(bearer(h.staffToken))
        .send({ resetPassword: true })
        .expect(200);

      await h.http
        .post('/auth/refresh')
        .send({ refreshToken: session.refreshToken })
        .expect(401);
    });

    it('has no self-serve signup', async () => {
      await h.http
        .post('/auth/register')
        .send({ email: `nope-${uniq()}@ex.com`, password: 'password123' })
        .expect(404);
      await h.http
        .post('/api/v1/businesses')
        .send({ name: 'Self Serve Ltd' })
        .expect(404);
    });
  });

  describe('tenant isolation', () => {
    it('keeps each business to its own products', async () => {
      const a = await provision(h, { canSell: true });
      const b = await provision(h, { canSell: true });
      const tokenA = (await signIn(h, a)).accessToken;
      const tokenB = (await signIn(h, b)).accessToken;

      const created = await offer(h, tokenA, { sku: 'W-1', price: 9.99 });

      const listA = await h.http
        .get('/api/v1/products')
        .set(bearer(tokenA))
        .expect(200);
      expect(listA.body.data).toHaveLength(1);

      const listB = await h.http
        .get('/api/v1/products')
        .set(bearer(tokenB))
        .expect(200);
      expect(listB.body.data).toHaveLength(0);

      // No cross-tenant IDOR: by id, B gets a 404 for read and write alike.
      await h.http
        .get(`/api/v1/products/${created.id}`)
        .set(bearer(tokenB))
        .expect(404);
      await h.http
        .patch(`/api/v1/products/${created.id}`)
        .set(bearer(tokenB))
        .send({ price: 0.01 })
        .expect(404);
    });

    it('gives suppliers no way to create or delete a product themselves', async () => {
      const a = await provision(h, { canSell: true });
      const token = (await signIn(h, a)).accessToken;
      const created = await offer(h, token);
      await h.http
        .post('/api/v1/products')
        .set(bearer(token))
        .send({ name: 'W', sku: 'X', category: 'tools', price: 1, stock: 1 })
        .expect(404);
      await h.http
        .delete(`/api/v1/products/${created.id}`)
        .set(bearer(token))
        .expect(404);
      // What the goods are is the catalogue's: not editable by the supplier.
      await h.http
        .patch(`/api/v1/products/${created.id}`)
        .set(bearer(token))
        .send({ name: 'Renamed' })
        .expect(400);
    });

    it('rejects a duplicate code with 409, not a 500', async () => {
      const a = await provision(h, { canSell: true });
      const token = (await signIn(h, a)).accessToken;
      const body = {
        name: 'Widget',
        sku: 'DUP-1',
        category: 'tools',
        price: 1,
        stock: 1,
      };
      await h.http
        .post('/api/v1/product-requests')
        .set(bearer(token))
        .send(body)
        .expect(201);
      const again = await h.http
        .post('/api/v1/product-requests')
        .set(bearer(token))
        .send(body)
        .expect(409);
      expect(again.body.details).toEqual({ field: 'sku' });

      // Renaming a product's code onto another product's is refused the same way.
      const first = await offer(h, token, { sku: 'CODE-A' });
      await offer(h, token, { sku: 'CODE-B' });
      await h.http
        .patch(`/api/v1/products/${first.id}`)
        .set(bearer(token))
        .send({ sku: 'CODE-B' })
        .expect(409);
    });

    it('validates money and quantities at the edge', async () => {
      const a = await provision(h, { canSell: true });
      const token = (await signIn(h, a)).accessToken;
      const base = {
        name: 'W',
        sku: `S-${uniq()}`,
        category: 'tools',
        stock: 1,
      };
      for (const price of [-1, 0, 1.234, 1e12]) {
        await h.http
          .post('/api/v1/product-requests')
          .set(bearer(token))
          .send({ ...base, price })
          .expect(400);
      }
      await h.http
        .post('/api/v1/product-requests')
        .set(bearer(token))
        .send({ ...base, price: 1, stock: 3_000_000_000 })
        .expect(400);
    });

    it('cuts off a suspended business on its very next request', async () => {
      const a = await provision(h);
      const session = await signIn(h, a);
      await h.http
        .get('/api/v1/business')
        .set(bearer(session.accessToken))
        .expect(200);

      await h.http
        .patch(`/platform/v1/businesses/${a.businessId}/standing`)
        .set(bearer(h.staffToken))
        .send({ status: 'SUSPENDED', reason: 'e2e' })
        .expect(200);

      await h.http
        .get('/api/v1/business')
        .set(bearer(session.accessToken))
        .expect(401);
      await h.http
        .post('/auth/token')
        .set(bearer(session.identityToken))
        .send({ businessId: a.businessId })
        .expect(401);
    });
  });

  describe('RBAC', () => {
    it('gates reads, requests and publishing by role', async () => {
      const owner = await provision(h, { canSell: true });
      const ownerToken = (await signIn(h, owner)).accessToken;
      const created = await offer(h, ownerToken, { price: 5, stock: 5 });
      const product = { body: created };

      const staff = await addUser(h, owner.businessId, 'Staff');
      const staffToken = (await signIn(h, staff)).accessToken;
      await h.http.get('/api/v1/products').set(bearer(staffToken)).expect(200);
      await h.http
        .post('/api/v1/product-requests')
        .set(bearer(staffToken))
        .send({
          name: 'W',
          sku: `S-${uniq()}`,
          category: 'tools',
          price: 1,
          stock: 1,
        })
        .expect(403);

      // Warehouse may edit stock but not change what is offered — neither through
      // the listing route nor by editing `status` directly. (Assigned products
      // start offered, so the change tried is pausing it.)
      const warehouse = await addUser(h, owner.businessId, 'Warehouse');
      const whToken = (await signIn(h, warehouse)).accessToken;
      await h.http
        .patch(`/api/v1/products/${product.body.id}`)
        .set(bearer(whToken))
        .send({ stock: 50 })
        .expect(200);
      await h.http
        .patch(`/api/v1/products/${product.body.id}`)
        .set(bearer(whToken))
        .send({ status: 'DRAFT' })
        .expect(403);
      await h.http
        .patch(`/api/v1/products/${product.body.id}/listing`)
        .set(bearer(whToken))
        .send({ published: false })
        .expect(403);
    });

    it('has no tenant route that adds a team member', async () => {
      const owner = await provision(h);
      const token = (await signIn(h, owner)).accessToken;
      await h.http
        .post('/api/v1/memberships')
        .set(bearer(token))
        .send({ email: `x-${uniq()}@ex.com`, roleName: 'Staff' })
        .expect(404);
    });

    it('revokes a suspended membership on its next request', async () => {
      const owner = await provision(h);
      const member = await addUser(h, owner.businessId, 'Staff');
      const token = (await signIn(h, member)).accessToken;

      await h.http
        .patch(`/platform/v1/users/${member.membershipId}`)
        .set(bearer(h.staffToken))
        .send({ status: 'SUSPENDED' })
        .expect(200);

      await h.http.get('/api/v1/memberships').set(bearer(token)).expect(401);
    });

    it('keeps tenant and staff tokens on their own planes', async () => {
      const owner = await provision(h);
      const token = (await signIn(h, owner)).accessToken;
      await h.http
        .get('/platform/v1/businesses')
        .set(bearer(token))
        .expect(401);
      await h.http
        .get('/api/v1/business')
        .set(bearer(h.staffToken))
        .expect(401);
    });
  });

  describe('the public contact form', () => {
    it('records a request and keeps it staff-only', async () => {
      // Regression: INSERT … RETURNING tripped RLS for the anonymous caller → 500.
      await h.http
        .post('/access-requests')
        .send({
          companyName: `Prospect ${uniq()}`,
          contactName: 'A Buyer',
          email: `prospect-${uniq()}@ex.com`,
          interest: 'BUY',
        })
        .expect(202);

      const queue = await h.http
        .get('/platform/v1/access-requests')
        .set(bearer(h.staffToken))
        .expect(200);
      expect(queue.body.meta.total).toBeGreaterThan(0);

      await h.http.get('/platform/v1/access-requests').expect(401);
      const tenant = await provision(h);
      const token = (await signIn(h, tenant)).accessToken;
      await h.http
        .get('/platform/v1/access-requests')
        .set(bearer(token))
        .expect(401);
    });
  });

  it('never leaks internals in an error body', async () => {
    const res = await h.http
      .get('/api/v1/products')
      .set(bearer('garbage'))
      .expect(401);
    expect(res.body).toEqual(
      expect.objectContaining({ statusCode: 401, message: expect.any(String) }),
    );
    expect(JSON.stringify(res.body)).not.toMatch(/prisma|stack|at \w+ \(/i);
  });
});
