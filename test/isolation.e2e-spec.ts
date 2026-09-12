/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
/**
 * End-to-end proof of the two isolation guarantees and the RBAC gate.
 *
 * REQUIRES a live, migrated, SEEDED database (role templates must exist):
 *   yarn db:migrate && yarn db:seed
 * Run with: yarn test:e2e
 *
 * Flow: two users each onboard their own business; a product created in business A is
 * invisible to business B (list shows nothing; direct GET by id is 404). Then a Staff
 * member of A can read but not delete — the RBAC gate.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AppModule } from '../src/app.module';

const uniq = () => Math.random().toString(36).slice(2, 10);

describe('Tenant isolation + RBAC (e2e)', () => {
  let app: INestApplication;
  let http: ReturnType<typeof request>;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleRef.createNestApplication();
    // Mirror main.ts so DTO validation behaves as in production.
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
    http = request(app.getHttpServer());
  });

  afterAll(async () => {
    await app.close();
  });

  async function registerAndLogin(email: string, password = 'password123') {
    await http.post('/auth/register').send({ email, password }).expect(201);
    const res = await http
      .post('/auth/login')
      .send({ email, password })
      .expect(200);
    return res.body.identityToken as string;
  }

  async function onboard(identityToken: string, name: string) {
    const res = await http
      .post('/api/v1/businesses')
      .set('Authorization', `Bearer ${identityToken}`)
      .send({ name })
      .expect(201);
    return res.body.business.id as string;
  }

  async function tenantToken(identityToken: string, businessId: string) {
    const res = await http
      .post('/auth/token')
      .set('Authorization', `Bearer ${identityToken}`)
      .send({ businessId })
      .expect(200);
    return res.body.accessToken as string;
  }

  it('isolates products between businesses and gates by role', async () => {
    // Two owners, two businesses.
    const ownerA = await registerAndLogin(`a-${uniq()}@ex.com`);
    const ownerB = await registerAndLogin(`b-${uniq()}@ex.com`);
    const bizA = await onboard(ownerA, 'Alpha Traders');
    const bizB = await onboard(ownerB, 'Beta Supplies');
    const tokenA = await tenantToken(ownerA, bizA);
    const tokenB = await tenantToken(ownerB, bizB);

    // A creates a product.
    const created = await http
      .post('/api/v1/products')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ name: 'Widget', price: 9.99, stock: 100 })
      .expect(201);
    const productId = created.body.id as string;

    // A sees exactly its own product.
    const listA = await http
      .get('/api/v1/products')
      .set('Authorization', `Bearer ${tokenA}`)
      .expect(200);
    expect(listA.body.data).toHaveLength(1);

    // B sees none of A's products (RLS isolation).
    const listB = await http
      .get('/api/v1/products')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(listB.body.data).toHaveLength(0);

    // B cannot fetch A's product by id — 404, not the row (no cross-tenant IDOR).
    await http
      .get(`/api/v1/products/${productId}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(404);

    // RBAC: add a Staff member to A; they can read but not delete.
    const staffEmail = `s-${uniq()}@ex.com`;
    const staffIdentity = await registerAndLogin(staffEmail);
    await http
      .post('/api/v1/memberships')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({ email: staffEmail, roleName: 'Staff' })
      .expect(201);

    const staffToken = await tenantToken(staffIdentity, bizA);

    await http
      .get('/api/v1/products')
      .set('Authorization', `Bearer ${staffToken}`)
      .expect(200); // product.read granted to Staff

    await http
      .delete(`/api/v1/products/${productId}`)
      .set('Authorization', `Bearer ${staffToken}`)
      .expect(403); // product.delete NOT granted to Staff
  });
});
