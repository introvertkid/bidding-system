import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { maskName } from '../../common/utils/mask-name';
import { User, UserRole } from '../users/entities/user.entity';
import { CreateProductDto, UpdateProductDto } from './dto/product.dto';
import { Product } from './entities/product.entity';

@Injectable()
export class ProductsService {
  constructor(
    @InjectRepository(Product)
    private productsRepository: Repository<Product>,
    private dataSource: DataSource,
  ) {}

  async create(createData: CreateProductDto, sellerId: string): Promise<Product> {
    const newProduct = this.productsRepository.create({
      ...createData,
      sellerId,
    });
    return this.productsRepository.save(newProduct);
  }

  async findAll() {
    const products = await this.productsRepository.find({
      relations: { seller: true, category: true },
      order: { createdAt: 'DESC' },
    });
    return products.map((product) => this.toPublicProduct(product));
  }

  async findOne(id: string) {
    const product = await this.findOneEntity(id);
    return this.toPublicProduct(product);
  }

  async update(
    id: string,
    updateData: UpdateProductDto,
    userId: string,
  ): Promise<Product> {
    const product = await this.findOneEntity(id);
    await this.ensureOwnerOrAdmin(product.sellerId, userId);
    const updated = this.productsRepository.merge(product, updateData);
    return this.productsRepository.save(updated);
  }

  async remove(id: string, userId: string): Promise<void> {
    const product = await this.findOneEntity(id);
    await this.ensureOwnerOrAdmin(product.sellerId, userId);
    await this.productsRepository.remove(product);
  }

  private async findOneEntity(id: string): Promise<Product> {
    const product = await this.productsRepository.findOne({
      where: { id },
      relations: { seller: true, category: true },
    });

    if (!product) {
      throw new NotFoundException(`Không tìm thấy sản phẩm với ID ${id}`);
    }
    return product;
  }

  private toPublicProduct(product: Product) {
    return {
      id: product.id,
      title: product.title,
      description: product.description,
      images: product.images,
      categoryId: product.categoryId,
      category: product.category ?? null,
      sellerId: product.sellerId,
      seller: product.seller
        ? {
            id: product.seller.id,
            fullName: product.seller.fullName
              ? maskName(product.seller.fullName)
              : undefined,
          }
        : undefined,
      createdAt: product.createdAt,
      updatedAt: product.updatedAt,
    };
  }

  private async ensureOwnerOrAdmin(
    ownerId: string,
    userId: string,
  ): Promise<void> {
    if (ownerId === userId) return;
    const actor = await this.dataSource
      .getRepository(User)
      .findOneBy({ id: userId });
    if (actor?.role === UserRole.ADMIN) return;
    throw new ForbiddenException('Bạn không có quyền thao tác trên sản phẩm này');
  }
}
