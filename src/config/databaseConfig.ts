import { TypeOrmModuleOptions } from '@nestjs/typeorm';

export const databaseConfig = (): TypeOrmModuleOptions => ({
  type: 'mongodb',
  url: process.env.DATABASE_URI ?? 'mongodb://localhost:27017',
  database: process.env.DATABASE_NAME ?? 'autofik_billing',
  synchronize: true,
  autoLoadEntities: true,
  logging: process.env.NODE_ENV === 'development',
});
