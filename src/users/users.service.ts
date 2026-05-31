import { Injectable } from '@nestjs/common';
import { CreateUserDto } from './dto/createUser.dto';
import { PrismaService } from 'src/prisma/prisma.service';

@Injectable()
export class UsersService {
constructor(private prisma: PrismaService) {}
 async createUser(data: CreateUserDto) {
    return this.prisma.user.create({
      data,
    });
  }

  async getUsers() {
    return this.prisma.user.findMany();
  }
}
