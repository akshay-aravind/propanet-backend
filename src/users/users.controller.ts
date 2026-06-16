import { Body, Controller, Get, Post } from '@nestjs/common';
import { UsersService } from './users.service';
import { CreateUserDto } from './dto/createuser.dto';
import { GetUsersQueryDto } from './dto/getuser.dto';

@Controller('users')
export class UsersController {
    constructor(private usersService: UsersService) {}
 @Post()
  createUser(@Body() body: CreateUserDto) {
    console.log(body, 'createUser')
    return this.usersService.createUser(body);
  }

  @Get()
  getUsers(@Body() body: GetUsersQueryDto) {
    return this.usersService.getUsers(body);
  }
}
