import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Delete,
  Query,
  UseGuards,
  ParseUUIDPipe,
  BadRequestException,
} from '@nestjs/common';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
  ApiQuery,
  ApiParam,
  ApiBody,
} from '@nestjs/swagger';
import { NooksService } from '../services/nooks.service';
import { CreateNookDto } from '../dto/create-nook.dto';
import { NookQueryDto } from '../dto/nook-query.dto';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { NookActiveGuard } from '../guards/nook-active.guard';
import { NookCreatorGuard } from '../guards/nook-creator.guard';
import { LockNookDto } from '../dto/lock-nook.dto';
import { MSG } from '../../../common/constants/messages';
import { GeoSection } from '../../geo/geo-section.decorator';

@ApiTags('Nooks')
@GeoSection('nooks')
@Controller('nooks')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard)
export class NooksController {
  constructor(private readonly nooksService: NooksService) {}

  @Get()
  @ApiOperation({
    summary: 'List nooks with filtering and pagination',
    description:
      'Get paginated list of nooks with various filters and sorting options',
  })
  @ApiResponse({
    status: 200,
    description: 'Nooks retrieved successfully',
  })
  async findAll(@Query() query: NookQueryDto, @CurrentUser() user: any) {
    return this.nooksService.findAll(query, user.userId);
  }

  @Post()
  @ApiOperation({
    summary: 'Create a new nook',
    description:
      'Create a new anonymous discussion nook that expires in 24 hours',
  })
  @ApiResponse({
    status: 201,
    description: 'Nook created successfully',
  })
  @ApiResponse({
    status: 400,
    description: 'Invalid input data',
  })
  @ApiBody({ type: CreateNookDto })
  async create(@CurrentUser() user: any, @Body() createNookDto: CreateNookDto) {
    return this.nooksService.create(createNookDto, user.userId);
  }

  @Get('stats')
  @ApiOperation({
    summary: 'Get global nook statistics',
    description:
      'Get statistics about nooks including active nooks, messages, etc.',
  })
  @ApiResponse({
    status: 200,
    description: 'Statistics retrieved successfully',
  })
  async getStats() {
    return this.nooksService.getGlobalStats();
  }

  @Get('my-nooks')
  @ApiOperation({ summary: 'Get nooks created by the current user' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async getMyNooks(
    @CurrentUser() user: any,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.nooksService.getMyNooks(user.userId, page || 1, limit || 8);
  }

  @Get('bookmarked')
  @ApiOperation({ summary: 'Get nooks bookmarked by the current user' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  async getBookmarkedNooks(
    @CurrentUser() user: any,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.nooksService.getBookmarkedNooks(
      user.userId,
      page || 1,
      limit || 8,
    );
  }

  @Get(':id')
  @UseGuards(NookActiveGuard)
  @ApiOperation({
    summary: 'Get single nook details',
    description: 'Get detailed information about a specific nook',
  })
  @ApiParam({ name: 'id', description: 'Nook ID' })
  @ApiResponse({
    status: 200,
    description: 'Nook retrieved successfully',
  })
  @ApiResponse({
    status: 404,
    description: 'Nook not found',
  })
  async findOne(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: any,
  ) {
    return this.nooksService.findOne(id, user.userId);
  }

  @Put(':id')
  @ApiOperation({
    summary: 'Edit a nook',
    description: 'Edit nook details. Only the creator can edit.',
  })
  @ApiParam({ name: 'id', description: 'Nook ID' })
  @ApiBody({
    schema: {
      properties: {
        title: { type: 'string' },
        description: { type: 'string' },
        urgency: { type: 'string', enum: ['high', 'medium', 'low'] },
        scope: { type: 'string', enum: ['global', 'company'] },
        hashtags: { type: 'array', items: { type: 'string' } },
      },
    },
  })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: any,
    @Body()
    dto: {
      title?: string;
      description?: string;
      urgency?: string;
      scope?: string;
      hashtags?: string[];
    },
  ) {
    return this.nooksService.update(id, user.userId, dto);
  }

  @Delete(':id')
  @ApiOperation({
    summary: 'Delete a nook',
    description:
      'Delete a nook (creator only). Soft-deletes the nook and all messages.',
  })
  @ApiParam({ name: 'id', description: 'Nook ID' })
  @ApiResponse({
    status: 200,
    description: 'Nook deleted successfully',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - not creator',
  })
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: any,
  ) {
    return this.nooksService.remove(id, user.userId);
  }

  @Post(':id/lock')
  @ApiOperation({
    summary: 'Lock a nook',
    description: 'Lock a nook to prevent new messages (admin only)',
  })
  @ApiParam({ name: 'id', description: 'Nook ID' })
  @ApiBody({ type: LockNookDto })
  @ApiResponse({
    status: 200,
    description: 'Nook locked successfully',
  })
  @ApiResponse({
    status: 403,
    description: 'Forbidden - admin only',
  })
  async lock(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() lockDto: LockNookDto,
    @CurrentUser() user: any,
  ) {
    // TODO: Add admin check
    const isAdmin = false; // Implement admin check
    if (!isAdmin) {
      throw new BadRequestException(MSG.NOOK.ADMIN_REQUIRED);
    }
    return this.nooksService.lock(id, lockDto.reason);
  }

  @Post(':id/bookmark')
  @ApiOperation({ summary: 'Toggle bookmark on a nook' })
  @ApiParam({ name: 'id', description: 'Nook ID' })
  async toggleNookBookmark(@CurrentUser() user: any, @Param('id') id: string) {
    return this.nooksService.toggleNookBookmark(id, user.userId);
  }

  @Post(':id/flag')
  @UseGuards(NookActiveGuard)
  @ApiOperation({
    summary: 'Flag a message for moderation',
    description: 'Flag an inappropriate message in a nook',
  })
  @ApiParam({ name: 'id', description: 'Nook ID' })
  @ApiResponse({
    status: 200,
    description: 'Message flagged successfully',
  })
  @ApiBody({
    schema: {
      type: 'object',
      properties: {
        messageId: { type: 'string', description: 'Message ID to flag' },
        reason: { type: 'string', description: 'Reason for flagging' },
      },
      required: ['messageId', 'reason'],
    },
  })
  async flagMessage(
    @Param('id', ParseUUIDPipe) nookId: string,
    @Body('messageId') messageId: string,
    @Body('reason') reason: string,
    @CurrentUser() user: any,
  ) {
    return this.nooksService.flagMessage(
      nookId,
      messageId,
      reason,
      user.userId,
    );
  }
}
