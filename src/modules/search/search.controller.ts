import { ANY_WINDOW_RIGHT } from '../auth/menu-action-map';
import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { Controller, Get, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery, ApiResponse } from '@nestjs/swagger';
import { SearchService, SearchResult } from './search.service';

@ApiTags('Search')
@Controller('search')
export class SearchController {
  constructor(private readonly searchService: SearchService) {}

  // ES-987: the Find window's own right is checked (the global guard reads this)
  @RequireMenuAction('FIND')
  @Get('global')
  @ApiOperation({ summary: 'Global search across all data types' })
  @ApiQuery({ name: 'q', type: 'string', description: 'Search query' })
  @ApiQuery({ name: 'type', type: 'string', required: false, description: 'Search type filter', enum: ['all', 'member', 'account', 'transaction', 'loan'] })
  @ApiQuery({ name: 'limit', type: 'number', required: false, description: 'Maximum results to return' })
  @ApiResponse({
    status: 200,
    description: 'Search results retrieved successfully',
    schema: {
      type: 'object',
      properties: {
        success: { type: 'boolean' },
        data: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              type: { type: 'string', enum: ['member', 'account', 'transaction', 'loan'] },
              title: { type: 'string' },
              subtitle: { type: 'string' },
              details: { type: 'string' },
              date: { type: 'string' },
              relevance: { type: 'number' }
            }
          }
        }
      }
    }
  })
  async globalSearch(
    @Query('q') query: string,
    @Query('type') type: string = 'all',
    @Query('limit') limit: number = 50
  ): Promise<{ success: boolean; data: SearchResult[] }> {
    // ES-1024: no debug logging of the query or of member rows; a failure is an HTTP error, not "no results"
    query = String(query ?? "").replace(/\u0000/g, ""); // a NUL byte cannot go into a Postgres query
    if (!query || query.trim().length === 0) return { success: true, data: [] };
    const results = await this.searchService.globalSearch(query.trim(), type, limit);
    return { success: true, data: results };
  }

  @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-1171
  @Get('suggestions')
  @ApiOperation({ summary: 'Get search suggestions' })
  @ApiQuery({ name: 'q', type: 'string', description: 'Search query for suggestions' })
  @ApiQuery({ name: 'limit', type: 'number', required: false, description: 'Maximum suggestions to return' })
  async getSearchSuggestions(
    @Query('q') query: string,
    @Query('limit') limit: number = 5
  ): Promise<{ success: boolean; data: string[] }> {
    query = String(query ?? "").replace(/\u0000/g, "");
    if (!query || query.trim().length < 2) return { success: true, data: [] };
    const suggestions = await this.searchService.getSearchSuggestions(query.trim(), limit);
    return { success: true, data: suggestions };
  }
}
