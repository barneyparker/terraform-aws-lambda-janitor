terraform {
  required_version = ">= 1.0.0"

  required_providers {
    archive = {
      source  = "hashicorp/archive"
      version = ">= 1.0.0"
    }

    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.19.0"
    }
  }
}
