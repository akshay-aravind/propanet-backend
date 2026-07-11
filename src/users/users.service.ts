import { ConflictException, Injectable, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { CreateUserDto } from './dto/createuser.dto';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { GetUsersQueryDto } from './dto/getuser.dto';


@Injectable()
export class UsersService {
constructor(private prisma: PrismaService) {}

async createUser(data: CreateUserDto) {
  // Normalize email
  const email = data.email.trim().toLowerCase();

  // Hash password before storing
  const SALT_ROUNDS = 10;
  const passwordHash = await bcrypt.hash(data.password, SALT_ROUNDS);

  try {
    const user = await this.prisma.user.create({
      data: {
        ...data,
        email,
        password: passwordHash,
      },
      //Exclude sensitive fields from the response
      select: {
        id: true,
        email: true,
        fullname: true,
        createdAt: true,
      },
    });

    return user;
  } catch (error) {
    //Handle DB-level unique constraint violation (race condition safety net)
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === 'P2002'
    ) {
      throw new ConflictException('Email already exists');
    }

    // Surface unexpected DB errors clearly instead of leaking stack traces
    throw new InternalServerErrorException('Could not create user');
  }
}

async getUsers(query: GetUsersQueryDto) {
  const { id, search } = query;

  // ── Single user path ──────────────────────────────────────────
  if (id) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      select: {
        id: true,
        fullname: true,
        email: true,
        createdAt: true,
      },
    });

    if (!user) throw new NotFoundException(`User ${id} not found`);
    return user;
  }

  // ── List path (paginated) ─────────────────────────────────────
  const page  = Math.max(1, query.page  ?? 1);
  const limit = Math.min(100, Math.max(1, query.limit ?? 20)); // hard cap at 100
  const skip  = (page - 1) * limit;

  const where: Prisma.UserWhereInput = search
    ? {
        OR: [
          { fullname:  { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
        ],
      }
    : {};

  // Run count + fetch in parallel — one round-trip cost instead of two
  const [total, users] = await this.prisma.$transaction([
    this.prisma.user.count({ where }),
    this.prisma.user.findMany({
      where,
      skip,
      take: limit,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        fullname: true,
        email: true,
        createdAt: true,
      },
    }),
  ]);

  return {
    data: users,
    meta: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
      hasNextPage: page < Math.ceil(total / limit),
    },
  };
}
}
