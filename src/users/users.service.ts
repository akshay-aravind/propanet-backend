import { ConflictException, Injectable } from '@nestjs/common';
import { CreateUserDto } from './dto/createUser.dto';
import { PrismaService } from 'src/prisma/prisma.service';

@Injectable()
export class UsersService {
constructor(private prisma: PrismaService) {}
async createUser(data: CreateUserDto) {
  const existingUser = await this.prisma.user.findUnique({
    where: {
      email: data.email,
    },
  });

  if (existingUser) {
    throw new ConflictException('Email already exists');
  }

  return this.prisma.user.create({
    data,
  });
}

  async getUsers() {
    return this.prisma.user.findMany();
  }
}
