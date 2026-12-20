import { z } from 'zod';
import {
  adminCategorySchema,
  categoryPublicSchema,
} from './modules/categories/categories.dto.js';
import {
  adminCategoryListQuerySchema,
  categoryIdParamsSchema,
  createCategoryBodySchema,
  deleteCategoryBodySchema,
  publicCategoryListQuerySchema,
  updateCategoryBodySchema,
} from './modules/categories/categories.validator.js';
import {
  previewMediaSchema,
  publicProductCardSchema,
  publicProductDetailSchema,
} from './modules/catalog/catalog.dto.js';
import {
  catalogListQuerySchema,
  productSlugParamsSchema,
} from './modules/catalog/catalog.validator.js';

type JsonObject = Record<string, unknown>;

const paginationMetaSchema = z.strictObject({
  page: z.number().int(),
  limit: z.number().int(),
  total: z.number().int(),
  totalPages: z.number().int(),
});

const errorAttachmentSchema = z.strictObject({
  field: z.string(),
  message: z.string(),
});

const errorEnvelopeSchema = z.strictObject({
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
    details: z.array(errorAttachmentSchema).optional(),
    requestId: z.string(),
  }),
});

function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonObject {
  const generated = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io,
    unrepresentable: 'any',
  }) as JsonObject;
  delete generated.$schema;
  return generated;
}

function inputProperties(schema: z.ZodType): {
  properties: Record<string, JsonObject>;
  required: Set<string>;
} {
  const generated = jsonSchema(schema, 'input');
  const properties =
    typeof generated.properties === 'object' && generated.properties !== null
      ? (generated.properties as Record<string, JsonObject>)
      : {};
  const required = new Set(
    Array.isArray(generated.required)
      ? (generated.required as unknown[]).filter(
          (value): value is string => typeof value === 'string',
        )
      : [],
  );
  return { properties, required };
}

function parametersFromObjectSchema(
  schema: z.ZodType,
  location: 'path' | 'query',
): JsonObject[] {
  const { properties, required } = inputProperties(schema);
  return Object.entries(properties).map(([name, property]) => ({
    name,
    in: location,
    required: location === 'path' ? true : required.has(name),
    schema: property,
  }));
}

function requestBody(schema: z.ZodType): JsonObject {
  return {
    required: true,
    content: {
      'application/json': {
        schema: jsonSchema(schema, 'input'),
      },
    },
  };
}

function schemaRef(name: string): JsonObject {
  return { $ref: `#/components/schemas/${name}` };
}

function singleEnvelope(schemaName: string): JsonObject {
  return {
    type: 'object',
    required: ['data'],
    properties: {
      data: schemaRef(schemaName),
    },
  };
}

function collectionEnvelope(schemaName: string): JsonObject {
  return {
    type: 'object',
    required: ['data', 'meta'],
    properties: {
      data: {
        type: 'array',
        items: schemaRef(schemaName),
      },
      meta: schemaRef('PaginationMeta'),
    },
  };
}

function response(description: string, schema?: JsonObject): JsonObject {
  if (schema === undefined) return { description };
  return {
    description,
    content: {
      'application/json': {
        schema,
      },
    },
  };
}

function errorResponse(description: string): JsonObject {
  return response(description, schemaRef('ErrorEnvelope'));
}

function securityMetadata(security: JsonObject[]): { security: JsonObject[] } {
  return { security };
}

/**
 * Builds the OpenAPI 3.1 contract for the M5 category and catalog routes from
 * the module Zod validators and DTO schemas (docs/architecture.md §9.5).
 */
export function buildOpenApiDocument(): JsonObject {
  return {
    openapi: '3.1.0',
    info: {
      title: 'PixelMart API',
      version: '0.1.0',
      description:
        'Server API contract generated from Zod schemas. Covers the M5 public catalog and Admin category routes.',
    },
    tags: [
      { name: 'Categories', description: 'Public active category reads.' },
      { name: 'Catalog', description: 'Public product list, search, filter and detail.' },
      {
        name: 'Admin Categories',
        description: 'Admin-only category governance.',
      },
    ],
    paths: {
      '/api/v1/categories': {
        get: {
          operationId: 'listPublicCategories',
          tags: ['Categories'],
          summary: 'List active categories',
          description:
            'Returns active, non-deleted categories sorted by name with collection pagination.',
          parameters: parametersFromObjectSchema(
            publicCategoryListQuerySchema,
            'query',
          ),
          responses: {
            '200': response(
              'Active categories.',
              collectionEnvelope('CategoryPublic'),
            ),
            '400': errorResponse('Invalid query parameters.'),
          },
        },
      },
      '/api/v1/products': {
        get: {
          operationId: 'listPublicProducts',
          tags: ['Catalog'],
          summary: 'List public products',
          description:
            'Applies the shared public visibility predicate, keyword search, combinable filters (AND), deterministic sorting and pagination. Unknown or inactive category slugs return an empty 200 page.',
          parameters: parametersFromObjectSchema(catalogListQuerySchema, 'query'),
          responses: {
            '200': response(
              'Public product cards.',
              collectionEnvelope('PublicProductCard'),
            ),
            '400': errorResponse('Invalid query parameters.'),
          },
        },
      },
      '/api/v1/products/{slug}': {
        get: {
          operationId: 'getPublicProductDetail',
          tags: ['Catalog'],
          summary: 'Get a public product by slug',
          description:
            'Returns the allowlisted public detail DTO. Non-public or missing products return 404. Optional valid credentials may add viewer ownership state for unblocked Buyers/Sellers; guests and blocked users receive viewer: null.',
          ...securityMetadata([{}, { bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(productSlugParamsSchema, 'path'),
          responses: {
            '200': response('Public product detail.', singleEnvelope('PublicProductDetail')),
            '400': errorResponse('Invalid product slug.'),
            '404': errorResponse('Product not found or not public.'),
          },
        },
      },
      '/api/v1/admin/categories': {
        get: {
          operationId: 'listAdminCategories',
          tags: ['Admin Categories'],
          summary: 'List categories (Admin)',
          description:
            'Lists non-deleted categories sorted by name with prefix search over name/slug and optional active filter. Requires an unblocked Admin session cookie or bearer JWT.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(
            adminCategoryListQuerySchema,
            'query',
          ),
          responses: {
            '200': response(
              'Admin category records.',
              collectionEnvelope('AdminCategory'),
            ),
            '400': errorResponse('Invalid query parameters.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
          },
        },
        post: {
          operationId: 'createCategory',
          tags: ['Admin Categories'],
          summary: 'Create a category',
          description:
            'Creates a category with a normalized globally unique slug. Actor and timestamps are server-set.',
          ...securityMetadata([{ bearerAuth: [] }]),
          requestBody: requestBody(createCategoryBodySchema),
          responses: {
            '201': response('Created category.', singleEnvelope('AdminCategory')),
            '400': errorResponse('Invalid category input.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
            '409': errorResponse('Duplicate category slug or name.'),
          },
        },
      },
      '/api/v1/admin/categories/{id}': {
        patch: {
          operationId: 'updateCategory',
          tags: ['Admin Categories'],
          summary: 'Update a category',
          description:
            'Updates whitelisted category fields. Setting active to false hides the category and its products through the public visibility predicate. Audit fields are server-set.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(categoryIdParamsSchema, 'path'),
          requestBody: requestBody(updateCategoryBodySchema),
          responses: {
            '200': response('Updated category.', singleEnvelope('AdminCategory')),
            '400': errorResponse('Invalid category id or input.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
            '404': errorResponse('Category not found.'),
            '409': errorResponse('Duplicate category slug or name.'),
          },
        },
        delete: {
          operationId: 'deleteCategory',
          tags: ['Admin Categories'],
          summary: 'Soft-delete a category',
          description:
            'Soft-deletes a category with active: false and audit fields. Refused with 409 CATEGORY_IN_USE when any product references the category, without writing.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(categoryIdParamsSchema, 'path'),
          requestBody: requestBody(deleteCategoryBodySchema),
          responses: {
            '204': response('Category soft-deleted; no response body.'),
            '400': errorResponse('Invalid category id or missing reason.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
            '404': errorResponse('Category not found.'),
            '409': errorResponse('Category is referenced by products.'),
          },
        },
      },
    },
    components: {
      schemas: {
        CategoryPublic: jsonSchema(categoryPublicSchema, 'output'),
        AdminCategory: jsonSchema(adminCategorySchema, 'output'),
        PreviewMedia: jsonSchema(previewMediaSchema, 'output'),
        PublicProductCard: jsonSchema(publicProductCardSchema, 'output'),
        PublicProductDetail: jsonSchema(publicProductDetailSchema, 'output'),
        PaginationMeta: jsonSchema(paginationMetaSchema, 'output'),
        ErrorEnvelope: jsonSchema(errorEnvelopeSchema, 'output'),
      },
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
  };
}
